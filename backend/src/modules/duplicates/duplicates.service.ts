import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ContentDuplicate, Exam, Game, Question, SharedExam, User, Workspace } from '../../database/entities';
import { shared } from '../../shared/engine';

export interface DuplicateInput {
  kind: 'question' | 'exam' | 'game';
  contentHash: string;
  canonicalId: string;
  duplicateId: string;
  workspaceId?: string | null;
  status?: string;
  reason?: 'exact' | 'similar';
  similarity?: number | null;
  metadata?: Record<string, unknown>;
}

/**
 * Duplicate content detection.
 *
 * The rules live in `src/core/duplicates.js` and are shared with the browser,
 * so «the same content» means the same thing on both sides. An exact repeat is
 * the same content; a near repeat is only a suspicion and is reported, never
 * removed. No exam snapshot, answer or score is ever touched here.
 */
@Injectable()
export class DuplicatesService {
  constructor(
    @InjectRepository(ContentDuplicate) private readonly rows: Repository<ContentDuplicate>,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(Game) private readonly games: Repository<Game>,
    @InjectRepository(SharedExam) private readonly sharedExams: Repository<SharedExam>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>
  ) {}

  /** Records a decision; a logging failure never blocks the teacher's save. */
  async record(input: DuplicateInput): Promise<void> {
    if (!input.contentHash) return;
    try {
      const existing = await this.rows.findOne({
        where: {
          kind: input.kind,
          contentHash: input.contentHash,
          canonicalId: input.canonicalId,
          duplicateId: input.duplicateId,
          reason: input.reason || 'similar'
        }
      });
      if (existing) return;
      await this.rows.save({
        kind: input.kind,
        contentHash: input.contentHash,
        canonicalId: input.canonicalId,
        duplicateId: input.duplicateId,
        workspaceId: input.workspaceId || null,
        status: input.status || 'reported',
        reason: input.reason || 'exact',
        similarity: input.similarity == null ? null : String(input.similarity),
        metadata: input.metadata || {}
      });
    } catch {
      /* advisory only */
    }
  }

  /** The published question that already holds this content, in any workspace. */
  async publishedDuplicate(contentHash: string, excludeId: string): Promise<Question | null> {
    if (!contentHash) return null;
    return (
      (await this.questions
        .createQueryBuilder('q')
        .where("q.status = 'active'")
        .andWhere("q.visibility = 'shared'")
        .andWhere("q.publish_status = 'published'")
        .andWhere('q.content_hash = :contentHash', { contentHash })
        .andWhere('q.id != :excludeId', { excludeId })
        .getOne()) || null
    );
  }

  /** The nearest already-saved question in the workspace with almost the same wording. */
  async similarQuestion(question: Question): Promise<{ row: Question; similarity: number } | null> {
    const payload = (question.payload || {}) as any;
    if (!payload.text) return null;
    const rows = await this.questions
      .createQueryBuilder('q')
      .where('q.workspace_id = :workspaceId', { workspaceId: question.workspaceId })
      .andWhere("q.status = 'active'")
      .andWhere('q.type = :type', { type: question.type })
      .andWhere('q.id != :id', { id: question.id })
      .orderBy('q.updated_at', 'DESC')
      .take(300)
      .getMany();
    let best: { row: Question; similarity: number } | null = null;
    for (const row of rows) {
      const other = (row.payload || {}) as any;
      const score = shared.duplicates.similarity(payloadOf(question).text, other.text);
      if (score >= shared.duplicates.SIMILAR_THRESHOLD && (!best || score > best.similarity)) {
        best = { row, similarity: score };
      }
    }
    return best;
  }

  // ------------------------------------------------------------- admin panel

  async list(query: Record<string, any>) {
    const qb = this.rows.createQueryBuilder('d');
    const status = String(query?.status || '').trim();
    if (status) qb.andWhere('d.status = :status', { status });
    const kind = String(query?.kind || '').trim();
    if (kind) qb.andWhere('d.kind = :kind', { kind });
    const reason = String(query?.reason || '').trim();
    if (reason) qb.andWhere('d.reason = :reason', { reason });
    qb.orderBy('d.created_at', 'DESC').take(200);
    const rows = await qb.getMany();
    const owners = await this.owners(rows);
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      status: row.status,
      reason: row.reason,
      similarity: row.similarity == null ? null : Number(row.similarity),
      canonicalId: row.canonicalId,
      duplicateId: row.duplicateId,
      workspaceId: row.workspaceId,
      owner: owners.get(String(row.workspaceId || '')) || null,
      createdAt: row.createdAt,
      resolvedAt: row.resolvedAt
    }));
  }

  /** Both sides of a decision, side by side, for the administrator. */
  async detail(id: string) {
    const row = await this.rows.findOne({ where: { id } });
    if (!row) return null;
    const owners = await this.owners([row]);
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      reason: row.reason,
      similarity: row.similarity == null ? null : Number(row.similarity),
      metadata: row.metadata,
      createdAt: row.createdAt,
      resolvedAt: row.resolvedAt,
      owner: owners.get(String(row.workspaceId || '')) || null,
      canonical: await this.content(row.canonicalId),
      duplicate: await this.content(row.duplicateId)
    };
  }

  /**
   * The administrator's decision.
   *
   * `remove` takes the duplicate out of the public bank (the owner keeps the
   * row and every record that references it); `dismiss` keeps it published.
   */
  async resolve(id: string, action: string, adminId: string) {
    const row = await this.rows.findOne({ where: { id } });
    if (!row) return null;
    if (action !== 'remove' && action !== 'dismiss') throw new Error('INVALID_ACTION');
    if (action === 'remove') await this.removeFromPublicBank(row);
    await this.rows.update(
      { id },
      { status: action === 'remove' ? 'auto_removed' : 'dismissed', resolvedBy: adminId, resolvedAt: new Date() }
    );
    return this.detail(id);
  }

  private async removeFromPublicBank(row: ContentDuplicate): Promise<void> {
    if (!row.duplicateId) return;
    if (row.kind === 'question') {
      await this.questions.update(
        { id: row.duplicateId },
        { visibility: 'private', publishStatus: 'private', updatedAt: new Date() }
      );
      return;
    }
    if (row.kind === 'exam') {
      const sharedRow = await this.sharedExams.findOne({ where: { id: row.duplicateId } });
      if (sharedRow) await this.sharedExams.update({ id: sharedRow.id }, { status: 'withdrawn', updatedAt: new Date() });
      return;
    }
    if (row.kind === 'game') {
      await this.games.update({ id: row.duplicateId }, { visibility: 'private', updatedAt: new Date() });
    }
  }

  private async content(id: string | null) {
    if (!id) return null;
    const sharedRow = await this.sharedExams.findOne({ where: { id } });
    if (sharedRow) {
      return {
        kind: 'shared_exam',
        title: sharedRow.title,
        grade: sharedRow.grade,
        subject: sharedRow.subject,
        questionCount: sharedRow.questionCount,
        status: sharedRow.status,
        workspaceId: sharedRow.workspaceId
      };
    }
    const exam = await this.exams.findOne({ where: { id } });
    if (exam) {
      return {
        kind: 'exam',
        title: exam.title,
        grade: exam.grade,
        subject: exam.subject,
        status: exam.status,
        questionCount: exam.publishedSnapshot ? ((exam.publishedSnapshot as any).questions || []).length : 0,
        workspaceId: exam.workspaceId
      };
    }
    const question = await this.questions.findOne({ where: { id } });
    if (question) {
      const payload = (question.payload || {}) as any;
      return {
        kind: 'question',
        type: question.type,
        text: payload.text || '',
        options: payload.options || [],
        correct: payload.correct,
        correctIndexes: payload.correctIndexes || [],
        acceptedAnswers: payload.acceptedAnswers || [],
        grade: payload.grade || '',
        subject: payload.subject || '',
        publishStatus: question.publishStatus,
        workspaceId: question.workspaceId
      };
    }
    const game = await this.games.findOne({ where: { id } });
    if (!game) return null;
    return {
      kind: 'game',
      title: game.title,
      gameType: game.gameType,
      grade: game.grade,
      subject: game.subject,
      visibility: game.visibility,
      status: game.status,
      stages: ((game.content as any)?.stages || []).length,
      workspaceId: game.workspaceId
    };
  }

  /** Workspace and owner names for a page of duplicate rows. */
  async owners(rows: ContentDuplicate[]) {
    const workspaceIds = Array.from(new Set(rows.map((row) => row.workspaceId).filter(Boolean))) as string[];
    const workspaces = workspaceIds.length ? await this.workspaces.findByIds(workspaceIds) : [];
    const byWorkspace = new Map(workspaces.map((row) => [row.id, row]));
    const userIds = Array.from(new Set(workspaces.map((row) => row.ownerUserId).filter(Boolean))) as string[];
    const users = userIds.length ? await this.users.findByIds(userIds) : [];
    const byUser = new Map(users.map((row) => [row.id, row]));
    const out = new Map<string, any>();
    for (const row of rows) {
      const workspace = row.workspaceId ? byWorkspace.get(row.workspaceId) : null;
      const user = workspace && workspace.ownerUserId ? byUser.get(workspace.ownerUserId) : null;
      out.set(String(row.workspaceId || ''), {
        workspaceId: row.workspaceId,
        workspaceName: workspace ? workspace.name : '',
        userId: workspace ? workspace.ownerUserId : null,
        name: user ? user.name || user.email : ''
      });
    }
    return out;
  }
}

function payloadOf(question: Question): any {
  return question.payload || {};
}
