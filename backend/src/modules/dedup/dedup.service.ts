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
  /** The inspected row's own created_at (questions): the earliest row of a hash is never withdrawn. */
  selfCreatedAt?: Date | string | null;
  /** The inspected row's own published_at (exams, games): same rule as selfCreatedAt. */
  selfPublishedAt?: Date | string | null;
  /** Short title of the inspected row, recorded as the canonical title when it is itself the original. */
  selfTitle?: string | null;
}

export interface DedupCandidate {
  id: string;
  title: string;
  ownerUserId: string | null;
}

export interface DedupOutcome {
  /** The original this content duplicates; the caller withdraws the new copy. */
  exact: DedupCandidate | null;
  /**
   * Same-hash published rows that are newer than the inspected row: the
   * inspected row is itself the original, so these are the copies the caller
   * withdraws instead. Never acted on inside the service.
   */
  later: Array<DedupCandidate>;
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

  /**
   * The content identity of a question: its text, options and answer, not its
   * filing.
   *
   * A grouped true/false question is identified by its statements too — their
   * texts, their own answers and their marks, in order. Two grouped questions
   * that share one instruction line are different questions whenever their
   * statements differ, so the statements are part of the hash. Their ids are
   * generated per row and are left out, exactly like a matching pair's ids: the
   * same content published from two workspaces still hashes the same way.
   */
  questionHash(payload: any): string {
    const p = payload || {};
    const statements = (Array.isArray(p.statements) ? p.statements : []).filter(
      (statement: any) => statement && typeof statement === 'object'
    );
    const content: Record<string, unknown> = {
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
    };
    // A question with no statements adds no key at all, so every hash stored
    // before grouped true/false existed is byte-identical to the one this
    // method computes today and needs no rewrite.
    if (statements.length) {
      content.statements = statements.map((statement: any) => ({
        text: String(statement.text || ''),
        correct: statement.correct === true ? true : statement.correct === false ? false : null,
        points: Number(statement.points) || 0
      }));
    }
    return this.hashContent(content);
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
    if (input.hash) {
      const found = await this.findExact(input);
      if (found.exact) {
        await this.record(input, {
          canonical: found.exact,
          matchType: 'exact',
          metric: 'sha256-canonical-json',
          score: 1,
          status: 'auto_withdrawn'
        });
        return { exact: found.exact, later: [], similar: [] };
      }
      if (found.later.length) {
        // The inspected row is itself the earliest published row of its hash:
        // it is the original and stays public. Each later copy is recorded
        // exactly as its own inspection would record it, so the audit trail is
        // the same whatever order rows are inspected in.
        for (const copy of found.later) {
          await this.record(
            { ...input, excludeId: copy.id, text: copy.title, ownerUserId: copy.ownerUserId },
            {
              canonical: {
                id: input.excludeId || '',
                title: String(input.selfTitle || input.text || '').slice(0, 200),
                ownerUserId: input.ownerUserId || null
              },
              matchType: 'exact',
              metric: 'sha256-canonical-json',
              score: 1,
              status: 'auto_withdrawn'
            }
          );
        }
        return { exact: null, later: found.later, similar: [] };
      }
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
    return { exact: null, later: [], similar };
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
   *
   * Rows are walked newest first, so the earliest row of a duplicate group is
   * always inspected last; combined with the earliest-wins rule in findExact
   * the outcome cannot depend on the order the rows come back in.
   */
  async scan(actor: string | null) {
    const report = { questions: 0, exams: 0, games: 0, withdrawn: 0, reported: 0 };

    const questions = await this.questions
      .createQueryBuilder('q')
      .where("q.status = 'active'")
      .andWhere("q.visibility = 'shared'")
      .andWhere("q.publish_status = 'published'")
      .andWhere("q.publication_state = 'active'")
      .orderBy('q.created_at', 'DESC')
      .addOrderBy('q.id', 'DESC')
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
        detectedBy: actor,
        selfCreatedAt: row.createdAt,
        selfTitle: this.questionTitle(row)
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

    const exams = await this.exams.find({
      where: { status: 'published', publicationState: 'active' },
      order: { publishedAt: 'DESC', id: 'DESC' }
    });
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
        detectedBy: actor,
        selfPublishedAt: row.publishedAt,
        selfTitle: row.title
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

    const games = await this.games.find({
      where: { visibility: 'shared', status: 'published', publicationState: 'active' },
      order: { publishedAt: 'DESC', id: 'DESC' }
    });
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
        detectedBy: actor,
        selfPublishedAt: row.publishedAt,
        selfTitle: row.title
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

  /**
   * The earliest published row of a hash is the original — whichever row the
   * inspection happens to be about, so the outcome never depends on the order
   * rows are visited in:
   *
   *  - the inspected row is newer than some other published row of the same
   *    hash → `exact` is the earliest of those and the caller withdraws the
   *    inspected row;
   *  - the inspected row is itself the earliest → `later` holds every other
   *    published row of the hash and the caller withdraws those instead; the
   *    original can never be flipped into a duplicate of its own copy.
   *
   * Ties on the timestamp are broken deterministically by the row id.
   */
  private async findExact(
    input: DedupInput
  ): Promise<{ exact: DedupCandidate | null; later: Array<DedupCandidate & { ownerUserId: string | null }> }> {
    let rows: Array<{ id: string; at: Date | null; title: string; ownerUserId: string | null }> = [];
    if (input.kind === 'question') {
      const found = await this.questions
        .createQueryBuilder('q')
        .where("q.status = 'active'")
        .andWhere("q.visibility = 'shared'")
        .andWhere("q.publish_status = 'published'")
        .andWhere("q.publication_state = 'active'")
        .andWhere('q.content_hash = :hash', { hash: input.hash })
        .andWhere('q.id <> :id', { id: input.excludeId || '00000000-0000-0000-0000-000000000000' })
        .orderBy('q.created_at', 'ASC')
        .addOrderBy('q.id', 'ASC')
        .getMany();
      rows = found.map((row) => ({
        id: row.id,
        at: row.createdAt || null,
        title: this.questionTitle(row),
        ownerUserId: row.createdBy
      }));
    } else if (input.kind === 'exam') {
      const found = await this.exams
        .createQueryBuilder('s')
        .where("s.status = 'published'")
        .andWhere("s.publication_state = 'active'")
        .andWhere('s.content_hash = :hash', { hash: input.hash })
        .andWhere('s.id <> :id', { id: input.excludeId || '00000000-0000-0000-0000-000000000000' })
        .orderBy('s.published_at', 'ASC')
        .addOrderBy('s.id', 'ASC')
        .getMany();
      rows = found.map((row) => ({ id: row.id, at: row.publishedAt || null, title: row.title, ownerUserId: row.designerUserId }));
    } else {
      const found = await this.games
        .createQueryBuilder('g')
        .where("g.visibility = 'shared'")
        .andWhere("g.status = 'published'")
        .andWhere("g.publication_state = 'active'")
        .andWhere('g.content_hash = :hash', { hash: input.hash })
        .andWhere('g.id <> :id', { id: input.excludeId || '00000000-0000-0000-0000-000000000000' })
        .orderBy('g.published_at', 'ASC')
        .addOrderBy('g.id', 'ASC')
        .getMany();
      rows = found.map((row) => ({ id: row.id, at: row.publishedAt || null, title: row.title, ownerUserId: row.ownerUserId }));
    }
    if (!rows.length) return { exact: null, later: [] };
    const selfAt = input.kind === 'question' ? input.selfCreatedAt || null : input.selfPublishedAt || null;
    if (selfAt && this.isEarlier({ at: selfAt, id: input.excludeId || '' }, rows[0])) {
      return { exact: null, later: rows.map((row) => ({ id: row.id, title: row.title, ownerUserId: row.ownerUserId })) };
    }
    return { exact: { id: rows[0].id, title: rows[0].title, ownerUserId: rows[0].ownerUserId }, later: [] };
  }

  /** True when the inspected row sorts strictly before the other row: earlier timestamp, then lower id. */
  private isEarlier(self: { at: Date | string | null; id: string }, other: { at: Date | string | null; id: string }): boolean {
    const a = self.at ? new Date(self.at).getTime() : NaN;
    const b = other.at ? new Date(other.at).getTime() : NaN;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    if (a !== b) return a < b;
    return String(self.id) < String(other.id);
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
