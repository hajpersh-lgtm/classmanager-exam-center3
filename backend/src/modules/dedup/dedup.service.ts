import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ContentDuplicate, Game, Question, SharedExam } from '../../database/entities';
import { shared } from '../../shared/engine';
import { examContentHash } from '../shared-exams/hash';

const D = shared.dedup;

export type DedupKind = 'question' | 'exam' | 'game';

export interface DedupInput {
  kind: DedupKind;
  hash: string;
  text: string;
  excludeId?: string;
  grade?: string;
  subject?: string;
  ownerUserId?: string | null;
  workspaceId?: string | null;
  detectedBy?: string | null;
}

export interface DedupCandidate {
  id: string;
  title: string;
  ownerUserId: string | null;
}

export interface DedupOutcome {
  /** The original this content duplicates; the caller withdraws the new copy. */
  exact: DedupCandidate | null;
  /** Probably duplicate pairs, reported for an administrator. Never auto-withdrawn. */
  similar: Array<DedupCandidate & { score: number }>;
}

/**
 * Duplicate detection for questions, exams and games.
 *
 * Every rule lives on the server: the hash of the content, which public row is
 * the original (the earliest published one), what is withdrawn and what is only
 * reported. A finding is written to `content_duplicates` with its metric, score
 * and moment, so an administrator can audit the decision later. Nothing is
 * deleted or merged — a duplicate only loses its place in the public bank and
 * keeps its owner, its history and a reference to the original.
 */
@Injectable()
export class DedupService {
  constructor(
    @InjectRepository(ContentDuplicate) private readonly rows: Repository<ContentDuplicate>,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(SharedExam) private readonly exams: Repository<SharedExam>,
    @InjectRepository(Game) private readonly games: Repository<Game>
  ) {}

  /** SHA-256 over the canonical JSON of the content. */
  hashContent(value: unknown): string {
    return createHash('sha256').update(D.canonicalJson(value)).digest('hex');
  }

  /** The content identity of a question: its text, options and answer, not its filing. */
  questionHash(payload: any): string {
    const p = payload || {};
    return this.hashContent({
      type: p.type || '',
      text: p.text || '',
      options: p.options || [],
      correct: p.correct === undefined ? null : p.correct,
      correctIndexes: p.correctIndexes || [],
      pairs: p.pairs || [],
      numericAnswer: p.numericAnswer === undefined ? null : p.numericAnswer,
      tolerance: p.tolerance === undefined ? 0 : p.tolerance,
      acceptedAnswers: p.acceptedAnswers || [],
      explanation: p.explanation || '',
      mediaUrl: p.mediaUrl || '',
      // Two questions whose only difference is the formula source are not the
      // same question, so the formula list is part of the content identity.
      formulas: p.formulas || []
    });
  }

  /** The content identity of a game: its stages and rules, not its title or filing. */
  gameHash(row: Game): string {
    return this.hashContent({
      format: row.format || 'native',
      resultMode: row.resultMode || '',
      gameType: row.gameType || '',
      content: row.content || {},
      settings: row.settings || {}
    });
  }

  examHash(snapshot: any, meta: any): string {
    return examContentHash(snapshot, meta);
  }

  /**
   * Compares one publication with the public bank of its kind.
   *
   * Exact matches are recorded as `auto_withdrawn` (the caller hides the new
   * copy); near matches are recorded as `reported` for a human. The comparison
   * is bounded and scoped to the same grade/subject when the content has them,
   * so a scan never turns into a full-table similarity join.
   */
  async inspect(input: DedupInput): Promise<DedupOutcome> {
    const exact = input.hash ? await this.findExact(input) : null;
    if (exact) {
      await this.record(input, {
        canonical: exact,
        matchType: 'exact',
        metric: 'sha256-canonical-json',
        score: 1,
        status: 'auto_withdrawn'
      });
      return { exact, similar: [] };
    }

    const similar = await this.findSimilar(input);
    for (const candidate of similar) {
      await this.record(input, {
        canonical: candidate,
        matchType: 'similar',
        metric: 'token-jaccard',
        score: candidate.score,
        status: 'reported'
      });
    }
    return { exact: null, similar };
  }

  // ------------------------------------------------------------------ admin

  /** The auditable findings, newest first, for the administrator's review. */
  async list(query: Record<string, any>) {
    const page = Math.max(1, Math.floor(Number(query?.page) || 1));
    const pageSize = Math.min(50, Math.max(1, Math.floor(Number(query?.pageSize) || 20)));
    const qb = this.rows.createQueryBuilder('d');
    const kind = String(query?.kind || '');
    if (D.KINDS.includes(kind)) qb.andWhere('d.kind = :kind', { kind });
    const status = String(query?.status || '');
    if (['auto_withdrawn', 'reported', 'dismissed'].includes(status)) qb.andWhere('d.status = :status', { status });
    const total = await qb.getCount();
    const items = await qb.orderBy('d.detectedAt', 'DESC').skip((page - 1) * pageSize).take(pageSize).getMany();
    return {
      items: items.map((row) => this.view(row)),
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      options: { kinds: D.KINDS, statuses: ['auto_withdrawn', 'reported', 'dismissed'] }
    };
  }

  async dismiss(id: string, actor: string | null) {
    await this.rows.update({ id }, { status: 'dismissed', details: { dismissedBy: actor } as any });
    const row = await this.rows.findOne({ where: { id } });
    return row ? this.view(row) : { ok: true };
  }

  /**
   * Re-checks the public bank that was published before this feature existed.
   *
   * Only exact duplicates are acted on: the earliest published row of a hash
   * stays public, every later row is withdrawn with a reference to it. Similar
   * pairs are reported and never touched. Existing history is untouched.
   */
  async scan(actor: string | null) {
    const report = { questions: 0, exams: 0, games: 0, withdrawn: 0, reported: 0 };

    const questions = await this.questions
      .createQueryBuilder('q')
      .where("q.status = 'active'")
      .andWhere("q.visibility = 'shared'")
      .andWhere("q.publish_status = 'published'")
      .andWhere("q.publication_state = 'active'")
      .getMany();
    for (const row of questions) {
      const hash = this.questionHash(row.payload);
      if (row.contentHash !== hash) await this.questions.update({ id: row.id }, { contentHash: hash });
      const outcome = await this.inspect({
        kind: 'question',
        hash,
        text: row.searchText || '',
        excludeId: row.id,
        grade: String((row.payload as any)?.grade || ''),
        subject: String((row.payload as any)?.subject || ''),
        ownerUserId: row.createdBy,
        workspaceId: row.workspaceId,
        detectedBy: actor
      });
      if (outcome.exact) {
        await this.questions.update(
          { id: row.id },
          { publicationState: 'duplicate', canonicalQuestionId: outcome.exact.id }
        );
        report.withdrawn += 1;
      }
      report.questions += 1;
      report.reported += outcome.similar.length;
    }

    const exams = await this.exams.find({ where: { status: 'published', publicationState: 'active' } });
    for (const row of exams) {
      const hash =
        row.contentHash ||
        examContentHash(row.snapshot, {
          title: row.title,
          description: row.description,
          grade: row.grade,
          field: row.field,
          subject: row.subject,
          chapter: row.chapter,
          topic: row.topic,
          examType: row.examType,
          difficulty: row.difficulty
        });
      if (row.contentHash !== hash) await this.exams.update({ id: row.id }, { contentHash: hash });
      const outcome = await this.inspect({
        kind: 'exam',
        hash,
        text: [row.title, row.description, row.subject, row.topic].join(' '),
        excludeId: row.id,
        grade: row.grade,
        subject: row.subject,
        ownerUserId: row.designerUserId,
        workspaceId: row.workspaceId,
        detectedBy: actor
      });
      if (outcome.exact) {
        await this.exams.update(
          { id: row.id },
          { publicationState: 'duplicate', canonicalSharedExamId: outcome.exact.id }
        );
        report.withdrawn += 1;
      }
      report.exams += 1;
      report.reported += outcome.similar.length;
    }

    const games = await this.games.find({ where: { visibility: 'shared', status: 'published', publicationState: 'active' } });
    for (const row of games) {
      const hash = this.gameHash(row);
      if (row.contentHash !== hash) await this.games.update({ id: row.id }, { contentHash: hash });
      const outcome = await this.inspect({
        kind: 'game',
        hash,
        text: this.gameText(row),
        excludeId: row.id,
        grade: row.grade,
        subject: row.subject,
        ownerUserId: row.ownerUserId,
        workspaceId: row.workspaceId,
        detectedBy: actor
      });
      if (outcome.exact) {
        await this.games.update({ id: row.id }, { publicationState: 'duplicate', canonicalGameId: outcome.exact.id });
        report.withdrawn += 1;
      }
      report.games += 1;
      report.reported += outcome.similar.length;
    }

    return report;
  }

  // ---------------------------------------------------------------- internals

  private gameText(row: Game): string {
    return [row.title, row.description, row.subject, row.topic, row.instructions].filter(Boolean).join(' ');
  }

  private questionTitle(row: Question): string {
    const text = String((row.payload as any)?.text || '').replace(/\s+/g, ' ').trim();
    return text.slice(0, 200) || 'سؤال بدون متن';
  }

  private async findExact(input: DedupInput): Promise<DedupCandidate | null> {
    if (input.kind === 'question') {
      const row = await this.questions
        .createQueryBuilder('q')
        .where("q.status = 'active'")
        .andWhere("q.visibility = 'shared'")
        .andWhere("q.publish_status = 'published'")
        .andWhere("q.publication_state = 'active'")
        .andWhere('q.content_hash = :hash', { hash: input.hash })
        .andWhere('q.id <> :id', { id: input.excludeId || '00000000-0000-0000-0000-000000000000' })
        .orderBy('q.created_at', 'ASC')
        .getOne();
      return row ? { id: row.id, title: this.questionTitle(row), ownerUserId: row.createdBy } : null;
    }
    if (input.kind === 'exam') {
      const row = await this.exams
        .createQueryBuilder('s')
        .where("s.status = 'published'")
        .andWhere("s.publication_state = 'active'")
        .andWhere('s.content_hash = :hash', { hash: input.hash })
        .andWhere('s.id <> :id', { id: input.excludeId || '00000000-0000-0000-0000-000000000000' })
        .orderBy('s.published_at', 'ASC')
        .getOne();
      return row ? { id: row.id, title: row.title, ownerUserId: row.designerUserId } : null;
    }
    const row = await this.games
      .createQueryBuilder('g')
      .where("g.visibility = 'shared'")
      .andWhere("g.status = 'published'")
      .andWhere("g.publication_state = 'active'")
      .andWhere('g.content_hash = :hash', { hash: input.hash })
      .andWhere('g.id <> :id', { id: input.excludeId || '00000000-0000-0000-0000-000000000000' })
      .orderBy('g.published_at', 'ASC')
      .getOne();
    return row ? { id: row.id, title: row.title, ownerUserId: row.ownerUserId } : null;
  }

  private async findSimilar(input: DedupInput): Promise<Array<DedupCandidate & { score: number }>> {
    const text = String(input.text || '').trim();
    if (text.length < 12) return [];
    const exclude = input.excludeId || '';
    let rows: Array<{ id: string; title: string; ownerUserId: string | null; text: string }> = [];

    if (input.kind === 'question') {
      const qb = this.questions
        .createQueryBuilder('q')
        .select(['q.id AS id', 'q.payload AS payload', 'q.search_text AS text', 'q.created_by AS owner'])
        .where("q.status = 'active'")
        .andWhere("q.visibility = 'shared'")
        .andWhere("q.publish_status = 'published'")
        .andWhere("q.publication_state = 'active'");
      if (exclude) qb.andWhere('q.id <> :exclude', { exclude });
      if (input.grade) qb.andWhere("q.payload->>'grade' = :grade", { grade: input.grade });
      if (input.subject) qb.andWhere("q.payload->>'subject' = :subject", { subject: input.subject });
      const found = await qb.orderBy('q.created_at', 'ASC').take(D.MAX_CANDIDATES).getRawMany();
      rows = found.map((row) => ({
        id: row.id,
        title: String((row.payload || {}).text || '').replace(/\s+/g, ' ').trim().slice(0, 200),
        ownerUserId: row.owner || null,
        text: row.text || ''
      }));
    } else if (input.kind === 'exam') {
      const qb = this.exams
        .createQueryBuilder('s')
        .where("s.status = 'published'")
        .andWhere("s.publication_state = 'active'");
      if (exclude) qb.andWhere('s.id <> :exclude', { exclude });
      if (input.grade) qb.andWhere('s.grade = :grade', { grade: input.grade });
      if (input.subject) qb.andWhere('s.subject = :subject', { subject: input.subject });
      const found = await qb.orderBy('s.published_at', 'ASC').take(D.MAX_CANDIDATES).getMany();
      rows = found.map((row) => ({
        id: row.id,
        title: row.title,
        ownerUserId: row.designerUserId,
        text: [row.title, row.description, row.subject, row.topic].join(' ')
      }));
    } else {
      const qb = this.games
        .createQueryBuilder('g')
        .where("g.visibility = 'shared'")
        .andWhere("g.status = 'published'")
        .andWhere("g.publication_state = 'active'");
      if (exclude) qb.andWhere('g.id <> :exclude', { exclude });
      if (input.grade) qb.andWhere('g.grade = :grade', { grade: input.grade });
      if (input.subject) qb.andWhere('g.subject = :subject', { subject: input.subject });
      const found = await qb.orderBy('g.published_at', 'ASC').take(D.MAX_CANDIDATES).getMany();
      rows = found.map((row) => ({
        id: row.id,
        title: row.title,
        ownerUserId: row.ownerUserId,
        text: this.gameText(row)
      }));
    }

    const scored = rows
      .map((row) => ({ id: row.id, title: row.title, ownerUserId: row.ownerUserId, score: D.similarity(text, row.text) }))
      .filter((row) => D.classifySimilarity(row.score))
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);
    return scored;
  }

  private async record(
    input: DedupInput,
    finding: { canonical: DedupCandidate; matchType: 'exact' | 'similar'; metric: string; score: number; status: string }
  ) {
    const row = this.rows.create({
      kind: input.kind,
      canonicalId: finding.canonical.id,
      duplicateId: input.excludeId || '',
      matchType: finding.matchType,
      metric: finding.metric,
      score: String(finding.score),
      status: finding.status,
      canonicalTitle: finding.canonical.title.slice(0, 200),
      duplicateTitle: String(input.text || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      canonicalOwnerUserId: finding.canonical.ownerUserId || null,
      duplicateOwnerUserId: input.ownerUserId || null,
      workspaceId: input.workspaceId || null,
      details: {
        grade: input.grade || '',
        subject: input.subject || '',
        hash: finding.matchType === 'exact' ? input.hash : ''
      },
      detectedBy: input.detectedBy || null
    });
    // One row per (kind, original, duplicate, match type): a repeated publish
    // never multiplies the audit trail.
    await this.rows.createQueryBuilder().insert().values(row).orIgnore().execute();
  }

  private view(row: ContentDuplicate) {
    return {
      id: row.id,
      kind: row.kind,
      kindLabel: D.kindLabel(row.kind),
      canonicalId: row.canonicalId,
      duplicateId: row.duplicateId,
      matchType: row.matchType,
      matchLabel: D.matchLabel(row.matchType),
      metric: row.metric,
      metricLabel: D.metricLabel(row.metric),
      score: Number(row.score) || 0,
      status: row.status,
      statusLabel: D.statusLabel(row.status),
      statusTone: D.statusTone(row.status),
      canonicalTitle: row.canonicalTitle,
      duplicateTitle: row.duplicateTitle,
      sentence: D.findingSentence(row),
      details: row.details || {},
      detectedAt: row.detectedAt
    };
  }
}
