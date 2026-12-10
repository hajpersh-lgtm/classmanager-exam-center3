import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import {
  ContentDuplicate,
  Exam,
  ExamAttempt,
  ExamQuestion,
  Question,
  SharedExam,
  SharedExamCopy,
  SharedExamVersion
} from '../../database/entities';
import { examContentHash, questionContentHash } from '../../common/content-hash';
import { shared } from '../../shared/engine';
import { WorkspaceAccess } from '../workspaces/access.service';

export interface SnapshotQuestion {
  type: string;
  points: number;
  payload: Record<string, unknown>;
}

export interface ExamTemplateSnapshot {
  exam: {
    title: string;
    description: string;
    grade: string;
    subject: string;
    durationMinutes: number;
    type: string;
    settings: Record<string, unknown>;
  };
  questions: SnapshotQuestion[];
}

/**
 * The colleague exam bank.
 *
 * A teacher publishes a complete exam as a *template*: its content is frozen
 * into an immutable `shared_exam_versions` row, and a colleague imports a
 * personal copy into their own workspace. Nothing here ever writes to an exam a
 * receiver already owns — a new version is only ever *offered*, and applying it
 * is the receiver's own decision.
 */
@Injectable()
export class ExamBankService {
  constructor(
    private readonly access: WorkspaceAccess,
    @InjectRepository(SharedExam) private readonly sharedExams: Repository<SharedExam>,
    @InjectRepository(SharedExamVersion) private readonly versions: Repository<SharedExamVersion>,
    @InjectRepository(SharedExamCopy) private readonly copies: Repository<SharedExamCopy>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(ExamQuestion) private readonly links: Repository<ExamQuestion>,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(ExamAttempt) private readonly attempts: Repository<ExamAttempt>,
    @InjectRepository(ContentDuplicate) private readonly duplicates: Repository<ContentDuplicate>,
    private readonly dataSource: DataSource
  ) {}

  // ------------------------------------------------------------- snapshots

  /**
   * Freezes an exam into a template. The copy is deep, so a later edit of the
   * source exam never rewrites what a colleague already received.
   */
  private async snapshotFor(workspaceId: string, examId: string) {
    const exam = await this.exams.findOne({ where: { id: examId, workspaceId } });
    if (!exam) throw new Error('EXAM_NOT_FOUND');
    const links = await this.links.find({ where: { examId }, order: { position: 'ASC' } });
    if (!links.length) throw new Error('EXAM_EMPTY');
    const bank = await this.questions.findByIds(links.map((link) => link.questionId));
    const byId = new Map(bank.map((row) => [row.id, row]));
    const questions: SnapshotQuestion[] = [];
    for (const link of links) {
      const row = byId.get(link.questionId);
      if (!row) throw new Error('QUESTION_MISSING');
      const payload = JSON.parse(JSON.stringify(row.payload || {}));
      delete payload.clientId;
      questions.push({ type: row.type, points: Number(link.points) || 0, payload });
    }
    const contentHash = examContentHash(
      { title: exam.title },
      questions.map((item) => Object.assign({ type: item.type }, item.payload))
    );
    const snapshot: ExamTemplateSnapshot = {
      exam: {
        title: exam.title,
        description: exam.description || '',
        grade: exam.grade || '',
        subject: exam.subject || '',
        durationMinutes: Number(exam.durationMinutes) || 0,
        type: exam.type,
        settings: exam.settings || {}
      },
      questions
    };
    return { exam, snapshot, contentHash };
  }

  private totalScore(snapshot: ExamTemplateSnapshot): number {
    const list = (snapshot && snapshot.questions) || [];
    return shared.util.roundTo(
      list.reduce((sum, item) => sum + (Number(item.points) || 0), 0),
      2
    );
  }

  /** The same exam already published in the public bank by someone else. */
  private async exactSharedDuplicate(contentHash: string, excludeId?: string): Promise<SharedExam | null> {
    if (!contentHash) return null;
    const qb = this.sharedExams
      .createQueryBuilder('s')
      .where("s.status = 'published'")
      .andWhere('s.content_hash = :contentHash', { contentHash });
    if (excludeId) qb.andWhere('s.id != :excludeId', { excludeId });
    return (await qb.getOne()) || null;
  }

  private async recordDuplicate(input: {
    contentHash: string;
    canonicalId: string;
    duplicateId: string;
    workspaceId?: string | null;
    metadata?: Record<string, unknown>;
  }) {
    try {
      await this.duplicates.save({
        kind: 'exam',
        contentHash: input.contentHash,
        canonicalId: input.canonicalId,
        duplicateId: input.duplicateId,
        workspaceId: input.workspaceId || null,
        status: 'auto_removed',
        reason: 'exact',
        metadata: input.metadata || {}
      });
    } catch {
      // Detection is advisory: never block the teacher's own operation.
    }
  }

  // -------------------------------------------------------------- publishing

  /** Publishes a workspace exam into the colleague bank as version 1. */
  async publish(userId: string, workspaceId: string, body: any) {
    await this.access.requireManager(userId, workspaceId);
    const examId = String(body?.examId || '');
    const built = await this.snapshotFor(workspaceId, examId);
    const snapshot = built.snapshot;
    const meta = {
      title: String(body?.title || snapshot.exam.title).trim().slice(0, 200),
      description: String(body?.description != null ? body.description : snapshot.exam.description).slice(0, 4000),
      grade: String(body?.grade != null ? body.grade : snapshot.exam.grade).trim().slice(0, 60),
      subject: String(body?.subject != null ? body.subject : snapshot.exam.subject).trim().slice(0, 120),
      durationMinutes: Math.max(
        0,
        Math.floor(Number(body?.durationMinutes != null ? body.durationMinutes : snapshot.exam.durationMinutes) || 0)
      ),
      type: snapshot.exam.type === 'practice' ? 'practice' : 'graded'
    };

    // An exact repeat never enters the public bank twice. The teacher's own
    // record is kept (withdrawn, still visible to its owner), so nothing is lost.
    const duplicate = await this.exactSharedDuplicate(built.contentHash);
    const saved = await this.dataSource.transaction(async (tx) => {
      const row = await tx.save(SharedExam, {
        ownerUserId: userId,
        workspaceId,
        sourceExamId: String(body?.examId || ''),
        ...meta,
        settings: snapshot.exam.settings || {},
        status: duplicate ? 'withdrawn' : 'published',
        currentVersion: 1,
        questionCount: snapshot.questions.length,
        totalScore: String(this.totalScore(snapshot)),
        contentHash: built.contentHash,
        publishedAt: new Date()
      });
      await tx.save(SharedExamVersion, {
        sharedExamId: row.id,
        version: 1,
        ...meta,
        settings: snapshot.exam.settings || {},
        snapshot: snapshot as any,
        note: String(body?.note || '').slice(0, 1000),
        createdBy: userId
      });
      return row;
    });
    if (duplicate) {
      await this.recordDuplicate({
        contentHash: built.contentHash,
        canonicalId: duplicate.id,
        duplicateId: saved.id,
        workspaceId,
        metadata: { title: meta.title, surface: 'colleague_bank' }
      });
    }
    return this.ownerView(await this.sharedExams.findOneOrFail({ where: { id: saved.id } }), duplicate ? duplicate.id : null);
  }

  /**
   * Publishes the next version of a shared exam. The previous version row is
   * never touched; every receiver is offered the new version instead of being
   * replaced.
   */
  async addVersion(userId: string, sharedId: string, body: any) {
    const row = await this.sharedExams.findOne({ where: { id: sharedId } });
    if (!row) throw new Error('SHARED_NOT_FOUND');
    if (row.ownerUserId !== userId) throw new Error('NOT_OWNER');
    const workspaceId = String(body?.workspaceId || row.workspaceId || '');
    if (!workspaceId) throw new Error('WORKSPACE_REQUIRED');
    await this.access.requireManager(userId, workspaceId);
    const examId = String(body?.examId || row.sourceExamId || '');
    const built = await this.snapshotFor(workspaceId, examId);
    const snapshot = built.snapshot;
    const meta = {
      title: String(body?.title || snapshot.exam.title).trim().slice(0, 200),
      description: String(body?.description != null ? body.description : snapshot.exam.description).slice(0, 4000),
      grade: String(body?.grade != null ? body.grade : snapshot.exam.grade || row.grade).slice(0, 60),
      subject: String(body?.subject != null ? body.subject : snapshot.exam.subject || row.subject).slice(0, 120),
      durationMinutes: Math.max(
        0,
        Math.floor(Number(body?.durationMinutes != null ? body.durationMinutes : snapshot.exam.durationMinutes) || 0)
      ),
      type: snapshot.exam.type === 'practice' ? 'practice' : 'graded'
    };
    const nextVersion = (Number(row.currentVersion) || 1) + 1;
    await this.dataSource.transaction(async (tx) => {
      await tx.save(SharedExamVersion, {
        sharedExamId: row.id,
        version: nextVersion,
        ...meta,
        settings: snapshot.exam.settings || {},
        snapshot: snapshot as any,
        note: String(body?.note || '').slice(0, 1000),
        createdBy: userId
      });
      await tx.update(
        SharedExam,
        { id: row.id },
        {
          ...meta,
          sourceExamId: examId,
          currentVersion: nextVersion,
          questionCount: snapshot.questions.length,
          totalScore: String(this.totalScore(snapshot)),
          contentHash: built.contentHash,
          status: 'published',
          updatedAt: new Date()
        }
      );
      // Offer — never apply — the new version to every receiver who holds an
      // older one. A copy that already saw it keeps its own decision.
      await tx
        .createQueryBuilder()
        .update(SharedExamCopy)
        .set({ pendingVersion: nextVersion, decidedAt: null, updatedAt: new Date() })
        .where('shared_exam_id = :sharedId', { sharedId })
        .andWhere('version < :nextVersion', { nextVersion })
        .execute();
    });
    return this.ownerView(await this.sharedExams.findOneOrFail({ where: { id: sharedId } }), null);
  }

  async withdraw(userId: string, sharedId: string) {
    const row = await this.sharedExams.findOne({ where: { id: sharedId } });
    if (!row) throw new Error('SHARED_NOT_FOUND');
    if (row.ownerUserId !== userId) throw new Error('FORBIDDEN');
    await this.sharedExams.update({ id: sharedId }, { status: 'withdrawn', updatedAt: new Date() });
    return { ok: true };
  }

  // ---------------------------------------------------------------- browsing

  /** The public bank: published templates only, filterable by grade/subject. */
  async list(teacherId: string, query: Record<string, any>) {
    const qb = this.sharedExams.createQueryBuilder('s').where("s.status = 'published'");
    const grade = String(query?.grade || '').trim();
    if (grade) qb.andWhere('s.grade = :grade', { grade });
    const subject = String(query?.subject || '').trim();
    if (subject) qb.andWhere('s.subject = :subject', { subject });
    const text = String(query?.text || '').trim();
    if (text) qb.andWhere('(s.title LIKE :text OR s.description LIKE :text)', { text: `%${text}%` });
    const order = String(query?.sort || 'newest');
    if (order === 'popular') qb.orderBy('s.import_count', 'DESC').addOrderBy('s.published_at', 'DESC');
    else if (order === 'updated') qb.orderBy('s.updated_at', 'DESC');
    else qb.orderBy('s.published_at', 'DESC');
    const rows = await qb.take(200).getMany();
    const workspaceId = String(query?.workspaceId || '').trim();
    let importedIds = new Set<string>();
    if (workspaceId) {
      const mine = await this.copies.find({ where: { workspaceId } });
      importedIds = new Set(mine.map((row) => row.sharedExamId));
    }
    return rows.map((row) => this.listView(row, importedIds.has(row.id), teacherId));
  }

  /** Everything this designer has published, including withdrawn rows. */
  async listMine(teacherId: string, workspaceId: string) {
    const rows = await this.sharedExams.find({
      where: { ownerUserId: teacherId, workspaceId },
      order: { createdAt: 'DESC' }
    });
    return Promise.all(
      rows.map(async (row) => {
        const copies = await this.copies.count({ where: { sharedExamId: row.id } });
        const versions = await this.versions.count({ where: { sharedExamId: row.id } });
        return Object.assign({}, this.ownerView(row, null), { copies, versions });
      })
    );
  }

  /** One template with its current content and, for the owner, every version. */
  async detail(teacherId: string, sharedId: string, workspaceId?: string) {
    const row = await this.sharedExams.findOne({ where: { id: sharedId } });
    if (!row) throw new Error('SHARED_NOT_FOUND');
    const isOwner = row.ownerUserId === teacherId;
    if (!isOwner && row.status !== 'published') throw new Error('SHARED_NOT_FOUND');
    const current = await this.versions.findOne({ where: { sharedExamId: sharedId, version: row.currentVersion } });
    const versionRows = isOwner
      ? await this.versions.find({ where: { sharedExamId: sharedId }, order: { version: 'DESC' } })
      : [];
    const copy = workspaceId ? await this.copies.findOne({ where: { sharedExamId: sharedId, workspaceId } }) : null;
    return {
      ...this.ownerView(row, null),
      isOwner,
      designerId: row.ownerUserId,
      content: current ? this.versionView(current) : null,
      versions: versionRows.map((item) => ({
        version: item.version,
        note: item.note,
        createdAt: item.createdAt,
        questionCount: ((item.snapshot as any)?.questions || []).length
      })),
      copy: copy ? await this.copyView(copy) : null
    };
  }

  /** The content of one version, so a receiver can review before accepting. */
  async versionContent(teacherId: string, sharedId: string, version: number) {
    const row = await this.sharedExams.findOne({ where: { id: sharedId } });
    if (!row) throw new Error('SHARED_NOT_FOUND');
    if (row.ownerUserId !== teacherId && row.status !== 'published') throw new Error('SHARED_NOT_FOUND');
    const versionRow = await this.versions.findOne({ where: { sharedExamId: sharedId, version } });
    if (!versionRow) throw new Error('VERSION_NOT_FOUND');
    return this.versionView(versionRow);
  }

  // ----------------------------------------------------------------- copies

  /** Imports a template as an independent draft in the receiver's workspace. */
  async importCopy(userId: string, sharedId: string, workspaceId: string) {
    if (!workspaceId) throw new Error('WORKSPACE_REQUIRED');
    await this.access.requireManager(userId, workspaceId);
    const row = await this.sharedExams.findOne({ where: { id: sharedId } });
    if (!row || row.status !== 'published') throw new Error('SHARED_NOT_FOUND');
    const existing = await this.copies.findOne({ where: { sharedExamId: sharedId, workspaceId } });
    if (existing) throw new Error('ALREADY_IMPORTED');
    const versionRow = await this.versions.findOne({ where: { sharedExamId: sharedId, version: row.currentVersion } });
    if (!versionRow) throw new Error('VERSION_NOT_FOUND');
    const list = snapshotQuestions(versionRow.snapshot);

    const examId = await this.dataSource.transaction(async (tx) => {
      const exam = await tx.save(Exam, {
        workspaceId,
        title: String(versionRow.title || row.title).slice(0, 200),
        description: versionRow.description || '',
        grade: versionRow.grade || '',
        subject: versionRow.subject || '',
        durationMinutes: Number(versionRow.durationMinutes) || 0,
        type: versionRow.type === 'practice' ? 'practice' : 'graded',
        settings: versionRow.settings || {},
        status: 'draft',
        createdBy: userId
      });
      for (let index = 0; index < list.length; index += 1) {
        const question = await this.insertQuestion(tx, workspaceId, list[index], userId);
        await tx.insert(ExamQuestion, {
          examId: exam.id,
          questionId: question.id,
          position: index,
          points: String(Number(list[index].points) || 0)
        });
      }
      return exam.id;
    });

    const copy = await this.copies.save({
      sharedExamId: row.id,
      version: row.currentVersion,
      workspaceId,
      examId,
      copiedBy: userId,
      pendingVersion: null,
      status: 'active'
    });
    await this.sharedExams.increment({ id: sharedId }, 'importCount', 1);
    return { ...(await this.copyView(copy)), examId };
  }

  /** The copies held by one workspace, with any offered version. */
  async listCopies(teacherId: string, workspaceId: string) {
    await this.access.requireMember(teacherId, workspaceId);
    const rows = await this.copies.find({ where: { workspaceId }, order: { createdAt: 'DESC' } });
    return Promise.all(rows.map((row) => this.copyView(row)));
  }

  /**
   * The receiver applies the offered version.
   *
   * A draft exam that nobody has taken yet is updated in place. Anything else —
   * a published exam, or one with attempts — is left untouched and a new draft
   * is created instead, so a published exam, its snapshot, answers and scores
   * are never rewritten.
   */
  async acceptVersion(teacherId: string, copyId: string) {
    const copy = await this.copies.findOne({ where: { id: copyId } });
    if (!copy) throw new Error('COPY_NOT_FOUND');
    await this.access.requireManager(teacherId, copy.workspaceId);
    if (!copy.pendingVersion) throw new Error('NO_PENDING_VERSION');
    const version = await this.versions.findOne({
      where: { sharedExamId: copy.sharedExamId, version: copy.pendingVersion }
    });
    if (!version) throw new Error('VERSION_NOT_FOUND');
    const list = snapshotQuestions(version.snapshot);
    const exam = copy.examId ? await this.exams.findOne({ where: { id: copy.examId } }) : null;
    const attempts = exam ? await this.attempts.count({ where: { examId: exam.id } }) : 0;
    const canReplace = !!(exam && exam.status === 'draft' && attempts === 0);

    const targetExamId = await this.dataSource.transaction(async (tx) => {
      let targetId: string;
      if (canReplace && exam) {
        await tx.delete(ExamQuestion, { examId: exam.id });
        for (let index = 0; index < list.length; index += 1) {
          const question = await this.insertQuestion(tx, copy.workspaceId, list[index], teacherId);
          await tx.insert(ExamQuestion, {
            examId: exam.id,
            questionId: question.id,
            position: index,
            points: String(Number(list[index].points) || 0)
          });
        }
        await tx.update(Exam, { id: exam.id }, { updatedAt: new Date() });
        targetId = exam.id;
      } else {
        const created = await tx.save(Exam, {
          workspaceId: copy.workspaceId,
          title: String(version.title).slice(0, 200),
          description: version.description || '',
          grade: version.grade || '',
          subject: version.subject || '',
          durationMinutes: Number(version.durationMinutes) || 0,
          type: version.type === 'practice' ? 'practice' : 'graded',
          settings: version.settings || {},
          status: 'draft',
          createdBy: teacherId
        });
        for (let index = 0; index < list.length; index += 1) {
          const question = await this.insertQuestion(tx, copy.workspaceId, list[index], teacherId);
          await tx.insert(ExamQuestion, {
            examId: created.id,
            questionId: question.id,
            position: index,
            points: String(Number(list[index].points) || 0)
          });
        }
        targetId = created.id;
      }
      await tx.update(
        SharedExamCopy,
        { id: copy.id },
        {
          version: copy.pendingVersion,
          pendingVersion: null,
          examId: targetId,
          status: 'active',
          decidedAt: new Date(),
          updatedAt: new Date()
        }
      );
      return targetId;
    });
    return { ok: true, examId: targetExamId, replaced: canReplace };
  }

  /** The receiver keeps the version they hold. */
  async dismissVersion(teacherId: string, copyId: string) {
    const copy = await this.copies.findOne({ where: { id: copyId } });
    if (!copy) throw new Error('COPY_NOT_FOUND');
    await this.access.requireManager(teacherId, copy.workspaceId);
    await this.copies.update({ id: copy.id }, { pendingVersion: null, decidedAt: new Date(), updatedAt: new Date() });
    return { ok: true };
  }

  private async insertQuestion(tx: any, workspaceId: string, item: SnapshotQuestion, createdBy: string | null) {
    const payload = JSON.parse(JSON.stringify(item.payload || {}));
    delete payload.clientId;
    return tx.save(Question, {
      workspaceId,
      type: item.type || 'mcq',
      payload,
      searchText: shared.taxonomy.searchText(payload),
      contentHash: questionContentHash(Object.assign({ type: item.type }, payload)),
      status: 'active',
      visibility: 'private',
      publishStatus: 'private',
      bankVersion: 1,
      createdBy
    });
  }

  private async copyView(copy: SharedExamCopy) {
    const row = await this.sharedExams.findOne({ where: { id: copy.sharedExamId } });
    return {
      id: copy.id,
      sharedExamId: copy.sharedExamId,
      version: copy.version,
      pendingVersion: copy.pendingVersion,
      status: copy.status || 'active',
      examId: copy.examId,
      workspaceId: copy.workspaceId,
      copiedAt: copy.createdAt,
      decidedAt: copy.decidedAt || null,
      title: row ? row.title : '',
      ownerUserId: row ? row.ownerUserId : null,
      currentVersion: row ? row.currentVersion : null
    };
  }

  private versionView(row: SharedExamVersion) {
    return {
      id: row.id,
      sharedExamId: row.sharedExamId,
      version: row.version,
      title: row.title,
      description: row.description,
      grade: row.grade,
      subject: row.subject,
      durationMinutes: row.durationMinutes,
      type: row.type,
      note: row.note,
      createdAt: row.createdAt,
      totalScore: this.totalScore({ questions: snapshotQuestions(row.snapshot) } as any),
      questions: snapshotQuestions(row.snapshot)
    };
  }

  private listView(row: SharedExam, imported: boolean, viewerId: string) {
    return Object.assign({}, this.ownerView(row, null), { imported, mine: row.ownerUserId === viewerId });
  }

  private ownerView(row: SharedExam, duplicateOf: string | null) {
    return {
      id: row.id,
      ownerUserId: row.ownerUserId,
      workspaceId: row.workspaceId,
      sourceExamId: row.sourceExamId,
      title: row.title,
      description: row.description,
      grade: row.grade,
      subject: row.subject,
      durationMinutes: row.durationMinutes,
      type: row.type,
      status: row.status,
      currentVersion: row.currentVersion,
      questionCount: row.questionCount,
      totalScore: Number(row.totalScore) || 0,
      importCount: row.importCount,
      publishedAt: row.publishedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      duplicateOf
    };
  }
}

/** The questions frozen inside a version row. */
function snapshotQuestions(snapshot: unknown): SnapshotQuestion[] {
  const list = (snapshot as any)?.questions;
  return Array.isArray(list) ? (list as SnapshotQuestion[]) : [];
}
