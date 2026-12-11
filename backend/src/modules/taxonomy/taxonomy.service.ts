import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  Question,
  TaxonomyChapter,
  TaxonomyField,
  TaxonomyFieldSubject,
  TaxonomyGrade,
  TaxonomyGradeSubject,
  TaxonomySubject,
  TaxonomyTopic
} from '../../database/entities';
import { errors } from '../../common/errors';
import { shared } from '../../shared/engine';

const tax = shared.taxonomy;

export interface TopicResult {
  topic: { id: string; name: string; subject: string | null };
  created: boolean;
}

/**
 * Owns the standardized question taxonomy. Every write normalizes names, so the
 * catalog cannot fill up with spacing/letter variants of the same entry, and a
 * value that already exists on an old question is adopted rather than lost.
 */
@Injectable()
export class TaxonomyService {
  constructor(
    @InjectRepository(TaxonomyGrade) private readonly grades: Repository<TaxonomyGrade>,
    @InjectRepository(TaxonomySubject) private readonly subjects: Repository<TaxonomySubject>,
    @InjectRepository(TaxonomyGradeSubject) private readonly links: Repository<TaxonomyGradeSubject>,
    @InjectRepository(TaxonomyChapter) private readonly chapters: Repository<TaxonomyChapter>,
    @InjectRepository(TaxonomyTopic) private readonly topics: Repository<TaxonomyTopic>,
    @InjectRepository(TaxonomyField) private readonly fields: Repository<TaxonomyField>,
    @InjectRepository(TaxonomyFieldSubject) private readonly fieldSubjects: Repository<TaxonomyFieldSubject>,
    @InjectRepository(Question) private readonly questions: Repository<Question>
  ) {}

  // ------------------------------------------------------------------ catalog

  async catalog() {
    const [grades, subjects, links, chapters, topics, fields, fieldLinks] = await Promise.all([
      this.grades.find({ order: { position: 'ASC' } }),
      this.subjects.find({ order: { position: 'ASC' } }),
      this.links.find(),
      this.chapters.find({ order: { position: 'ASC' } }),
      this.topics.find({ order: { name: 'ASC' } }),
      this.fields.find({ order: { position: 'ASC' } }),
      this.fieldSubjects.find({ order: { position: 'ASC' } })
    ]);
    const gradeById = new Map(grades.map((row) => [row.id, row.name]));
    const subjectById = new Map(subjects.map((row) => [row.id, row.name]));
    const fieldById = new Map(fields.map((row) => [row.id, row]));
    const branchNames: string[] = [];
    fields.forEach((row) => {
      if (row.branch && branchNames.indexOf(row.branch) < 0) branchNames.push(row.branch);
    });
    return {
      grades: grades.map((row) => ({ id: row.id, name: row.name, level: row.level, position: row.position, active: row.active })),
      subjects: subjects.map((row) => ({ id: row.id, name: row.name, position: row.position, active: row.active })),
      branches: branchNames.map((name) => ({ name: name })),
      fields: fields.map((row) => ({ id: row.id, name: row.name, branch: row.branch, position: row.position, active: row.active })),
      fieldSubjects: fieldLinks
        .map((row) => {
          const fieldRow = fieldById.get(row.fieldId);
          return {
            branch: fieldRow ? fieldRow.branch : '',
            field: fieldRow ? fieldRow.name : '',
            grade: gradeById.get(row.gradeId) || '',
            subject: subjectById.get(row.subjectId) || '',
            position: row.position
          };
        })
        .filter((row) => row.field && row.grade && row.subject),
      gradeSubjects: links
        .map((row) => ({
          grade: gradeById.get(row.gradeId) || '',
          subject: subjectById.get(row.subjectId) || '',
          position: row.position
        }))
        .filter((row) => row.grade && row.subject),
      chapters: chapters
        .filter((row) => subjectById.has(row.subjectId))
        .map((row) => ({
          id: row.id,
          subject: subjectById.get(row.subjectId),
          grade: row.gradeId ? gradeById.get(row.gradeId) || null : null,
          name: row.name,
          position: row.position,
          active: row.active
        })),
      topics: topics.map((row) => ({
        id: row.id,
        subject: row.subjectId ? subjectById.get(row.subjectId) || null : null,
        name: row.name,
        active: row.active
      })),
      questionTypes: tax.questionTypes(),
      difficulties: tax.difficulties()
    };
  }

  // --------------------------------------------------------------- resolution

  async resolveGrade(name: string): Promise<TaxonomyGrade | null> {
    const value = String(name || '').trim();
    if (!value) return null;
    const rows = await this.grades.find();
    const canonical = tax.resolveName(rows.map((row) => row.name), value);
    return rows.find((row) => row.name === canonical) || null;
  }

  async resolveSubject(name: string): Promise<TaxonomySubject | null> {
    const value = String(name || '').trim();
    if (!value) return null;
    const rows = await this.subjects.find();
    const canonical = tax.resolveName(rows.map((row) => row.name), value);
    return rows.find((row) => row.name === canonical) || null;
  }

  /** Adds a missing legacy value instead of dropping it. */
  async ensureGrade(name: string): Promise<TaxonomyGrade | null> {
    const value = String(name || '').trim().slice(0, 60);
    if (!value) return null;
    const existing = await this.resolveGrade(value);
    if (existing) return existing;
    try {
      return await this.grades.save({ name: value, level: 'عمومی', position: 500, active: true });
    } catch {
      return this.resolveGrade(value);
    }
  }

  async ensureSubject(name: string): Promise<TaxonomySubject | null> {
    const value = String(name || '').trim().slice(0, 120);
    if (!value) return null;
    const existing = await this.resolveSubject(value);
    if (existing) return existing;
    try {
      return await this.subjects.save({ name: value, position: 500, active: true });
    } catch {
      return this.resolveSubject(value);
    }
  }

  /** Resolves a رشته by name, optionally within one شاخه. */
  async resolveField(name: string, branch?: string): Promise<TaxonomyField | null> {
    const value = String(name || '').trim();
    if (!value) return null;
    const rows = await this.fields.find();
    const inBranch = branch ? rows.filter((row) => row.branch === String(branch).trim()) : rows;
    const canonical = tax.resolveName(inBranch.map((row) => row.name), value);
    return inBranch.find((row) => row.name === canonical) || null;
  }

  /** Adds a legacy field value instead of dropping it. */
  async ensureField(name: string, branch?: string): Promise<TaxonomyField | null> {
    const value = String(name || '').trim().slice(0, 120);
    if (!value) return null;
    const existing = await this.resolveField(value, branch);
    if (existing) return existing;
    const branchName = String(branch || '').trim().slice(0, 60);
    try {
      return await this.fields.save({ name: value, branch: branchName, position: 900, active: true });
    } catch {
      return this.resolveField(value, branchName);
    }
  }

  async ensureGradeSubject(grade: TaxonomyGrade | null, subject: TaxonomySubject | null) {
    if (!grade || !subject) return;
    const existing = await this.links.findOne({ where: { gradeId: grade.id, subjectId: subject.id } });
    if (existing) return;
    try {
      await this.links.insert({ gradeId: grade.id, subjectId: subject.id, position: 500 });
    } catch {
      /* a concurrent insert already linked them */
    }
  }

  async ensureChapter(
    subject: TaxonomySubject | null,
    grade: TaxonomyGrade | null,
    name: string
  ): Promise<TaxonomyChapter | null> {
    const value = String(name || '').trim().slice(0, 160);
    if (!subject || !value) return null;
    const rows = await this.chapters.find({ where: { subjectId: subject.id } });
    const sameGrade = rows.filter((row) => (row.gradeId || null) === (grade ? grade.id : null));
    const canonical = tax.resolveName(sameGrade.map((row) => row.name), value);
    if (canonical) return sameGrade.find((row) => row.name === canonical) || null;
    const elsewhere = rows.filter((row) => (row.gradeId || null) !== (grade ? grade.id : null));
    const sharedName = tax.resolveName(elsewhere.map((row) => row.name), value);
    if (sharedName) return elsewhere.find((row) => row.name === sharedName) || null;
    try {
      return await this.chapters.save({
        subjectId: subject.id,
        gradeId: grade ? grade.id : null,
        name: value,
        position: 500,
        active: true
      });
    } catch {
      const again = await this.chapters.find({ where: { subjectId: subject.id } });
      const key = tax.normalizeTopic(value);
      return again.find((row) => tax.normalizeTopic(row.name) === key) || null;
    }
  }

  /**
   * Reuses an equivalent topic or registers a new one. The normalized key is
   * what makes "كسرها" / "کسرها " / "کسرها" a single topic.
   */
  async ensureTopic(subject: TaxonomySubject | null, name: string, actor?: string | null): Promise<TopicResult | null> {
    const value = String(name || '').trim().slice(0, 160);
    const normalized = tax.normalizeTopic(value);
    if (!normalized) return null;
    const subjectId = subject ? subject.id : null;
    const rows = await this.topics.find();
    const existing = rows.find(
      (row) => row.normalized === normalized && (row.subjectId || null) === subjectId
    );
    if (existing) {
      return {
        topic: { id: existing.id, name: existing.name, subject: subject ? subject.name : null },
        created: false
      };
    }
    try {
      const row = await this.topics.save({
        subjectId,
        name: value,
        normalized,
        createdBy: actor || null,
        active: true
      });
      return { topic: { id: row.id, name: row.name, subject: subject ? subject.name : null }, created: true };
    } catch {
      const again = await this.topics.find();
      const row = again.find((item) => item.normalized === normalized && (item.subjectId || null) === subjectId);
      if (!row) throw errors.conflict('ثبت مبحث انجام نشد؛ دوباره تلاش کنید.');
      return { topic: { id: row.id, name: row.name, subject: subject ? subject.name : null }, created: false };
    }
  }

  async listTopics(subjectName?: string, query?: string) {
    const subject = subjectName ? await this.resolveSubject(subjectName) : null;
    const rows = await this.topics.find({ where: { active: true }, order: { name: 'ASC' } });
    const term = tax.normalizeTopic(query || '');
    return rows
      .filter((row) => !subject || (row.subjectId || null) === subject.id || row.subjectId == null)
      .filter((row) => !term || row.normalized.includes(term))
      .slice(0, 200)
      .map((row) => ({ id: row.id, name: row.name }));
  }

  /**
   * Canonicalizes a question's classification against the catalog and registers
   * anything missing. Returns the payload with canonical names and the keys used
   * by the server-side filters. Nothing is ever silently dropped.
   */
  async canonicalizePayload(payload: Record<string, any>, actor?: string | null) {
    const next: Record<string, any> = Object.assign({}, payload || {});
    const grade = next.grade ? await this.ensureGrade(next.grade) : null;
    const subject = next.subject ? await this.ensureSubject(next.subject) : null;
    if (grade) next.grade = grade.name;
    if (subject) next.subject = subject.name;
    if (grade && subject) await this.ensureGradeSubject(grade, subject);

    // شاخه و رشته are only meaningful for دهم تا دوازدهم; a legacy value that
    // is not in the official list is adopted, never dropped.
    if (next.field) {
      const field = await this.ensureField(next.field, next.branch);
      if (field) {
        next.field = field.name;
        next.branch = field.branch || String(next.branch || '').trim();
      }
    } else if (next.branch) {
      next.branch = String(next.branch).trim().slice(0, 60);
    }

    if (next.chapter && subject) {
      const chapter = await this.ensureChapter(subject, grade, next.chapter);
      if (chapter) next.chapter = chapter.name;
    }

    if (next.topic) {
      const topic = await this.ensureTopic(subject, next.topic, actor);
      if (topic) next.topic = topic.topic.name;
    }

    return Object.assign(next, tax.classification(next));
  }

  /** Normalized haystack for the Persian-tolerant search. */
  searchText(payload: Record<string, any>) {
    return tax.searchText(payload);
  }

  // ------------------------------------------------------------ admin writes

  private assertName(value: unknown, label: string, max: number): string {
    const name = String(value == null ? '' : value).trim().replace(/\s+/g, ' ');
    if (!name) throw errors.validation(label + ' را وارد کنید.');
    if (name.length > max) throw errors.validation('طول ' + label + ' بیش از حد مجاز است.');
    return name;
  }

  async createGrade(body: any) {
    const name = this.assertName(body?.name, 'نام پایه', 60);
    const existing = await this.resolveGrade(name);
    if (existing) throw errors.conflict('این پایه قبلاً ثبت شده است.');
    const position = Number.isFinite(Number(body?.position)) ? Number(body.position) : 500;
    return this.grades.save({
      name,
      level: String(body?.level || 'عمومی').trim().slice(0, 40) || 'عمومی',
      position,
      active: true
    });
  }

  async updateGrade(id: string, body: any) {
    const row = await this.grades.findOne({ where: { id } });
    if (!row) throw errors.notFound('پایه پیدا نشد.');
    const patch: Partial<TaxonomyGrade> = {};
    if (body?.name != null) {
      const name = this.assertName(body.name, 'نام پایه', 60);
      if (name !== row.name) {
        const clash = await this.resolveGrade(name);
        if (clash) throw errors.conflict('پایه‌ای با این نام وجود دارد.');
        await this.rewriteQuestionField('grade', row.name, name);
        patch.name = name;
      }
    }
    if (body?.level != null) patch.level = String(body.level).trim().slice(0, 40) || row.level;
    if (body?.position != null && Number.isFinite(Number(body.position))) patch.position = Number(body.position);
    if (body?.active != null) patch.active = body.active === true;
    await this.grades.update({ id }, patch);
    return this.grades.findOneOrFail({ where: { id } });
  }

  async createSubject(body: any) {
    const name = this.assertName(body?.name, 'نام درس', 120);
    const existing = await this.resolveSubject(name);
    if (existing) throw errors.conflict('این درس قبلاً ثبت شده است.');
    const position = Number.isFinite(Number(body?.position)) ? Number(body.position) : 500;
    const row = await this.subjects.save({ name, position, active: true });
    const gradeIds: string[] = Array.isArray(body?.gradeIds) ? body.gradeIds : [];
    for (let index = 0; index < gradeIds.length; index += 1) {
      const grade = await this.grades.findOne({ where: { id: String(gradeIds[index]) } });
      if (grade) await this.ensureGradeSubject(grade, row);
    }
    // A subject added for a رشته is linked to that field and the chosen grades.
    const fieldIds: string[] = Array.isArray(body?.fieldIds) ? body.fieldIds : [];
    for (const fieldId of fieldIds) {
      const field = await this.fields.findOne({ where: { id: String(fieldId) } });
      if (!field) continue;
      for (let index = 0; index < gradeIds.length; index += 1) {
        const grade = await this.grades.findOne({ where: { id: String(gradeIds[index]) } });
        if (!grade) continue;
        try {
          await this.fieldSubjects.insert({ fieldId: field.id, subjectId: row.id, gradeId: grade.id, position: index });
        } catch {
          /* the link already exists */
        }
      }
    }
    return row;
  }

  async updateSubject(id: string, body: any) {
    const row = await this.subjects.findOne({ where: { id } });
    if (!row) throw errors.notFound('درس پیدا نشد.');
    const patch: Partial<TaxonomySubject> = {};
    if (body?.name != null) {
      const name = this.assertName(body.name, 'نام درس', 120);
      if (name !== row.name) {
        const clash = await this.resolveSubject(name);
        if (clash) throw errors.conflict('درسی با این نام وجود دارد.');
        await this.rewriteQuestionField('subject', row.name, name);
        patch.name = name;
      }
    }
    if (body?.position != null && Number.isFinite(Number(body.position))) patch.position = Number(body.position);
    if (body?.active != null) patch.active = body.active === true;
    await this.subjects.update({ id }, patch);

    if (Array.isArray(body?.gradeIds)) {
      await this.links.delete({ subjectId: id });
      for (let index = 0; index < body.gradeIds.length; index += 1) {
        const grade = await this.grades.findOne({ where: { id: String(body.gradeIds[index]) } });
        if (grade) await this.links.insert({ gradeId: grade.id, subjectId: id, position: index });
      }
    }
    return this.subjects.findOneOrFail({ where: { id } });
  }

  async createChapter(body: any) {
    const subject = await this.subjects.findOne({ where: { id: String(body?.subjectId || '') } });
    if (!subject) throw errors.validation('درس معتبر نیست.');
    const grade = body?.gradeId ? await this.grades.findOne({ where: { id: String(body.gradeId) } }) : null;
    if (body?.gradeId && !grade) throw errors.validation('پایه معتبر نیست.');
    const name = this.assertName(body?.name, 'نام فصل', 160);
    const rows = await this.chapters.find({ where: { subjectId: subject.id } });
    const duplicate = rows.find(
      (row) => (row.gradeId || null) === (grade ? grade.id : null) && tax.normalizeTopic(row.name) === tax.normalizeTopic(name)
    );
    if (duplicate) throw errors.conflict('این فصل برای این درس ثبت شده است.');
    const position = Number.isFinite(Number(body?.position)) ? Number(body.position) : 500;
    return this.chapters.save({
      subjectId: subject.id,
      gradeId: grade ? grade.id : null,
      name,
      position,
      active: true
    });
  }

  async updateChapter(id: string, body: any) {
    const row = await this.chapters.findOne({ where: { id } });
    if (!row) throw errors.notFound('فصل پیدا نشد.');
    const patch: Partial<TaxonomyChapter> = {};
    if (body?.name != null) {
      const name = this.assertName(body.name, 'نام فصل', 160);
      if (name !== row.name) {
        const subject = await this.subjects.findOne({ where: { id: row.subjectId } });
        await this.rewriteQuestionField('chapter', row.name, name, subject ? subject.name : '');
        patch.name = name;
      }
    }
    if (body?.position != null && Number.isFinite(Number(body.position))) patch.position = Number(body.position);
    if (body?.active != null) patch.active = body.active === true;
    await this.chapters.update({ id }, patch);
    return this.chapters.findOneOrFail({ where: { id } });
  }

  async createTopic(body: any) {
    const name = this.assertName(body?.name, 'نام مبحث', 160);
    const subject = body?.subjectId ? await this.subjects.findOne({ where: { id: String(body.subjectId) } }) : null;
    const normalized = tax.normalizeTopic(name);
    if (!normalized) throw errors.validation('نام مبحث معتبر نیست.');
    const existing = await this.topics.findOne({ where: { normalized } });
    if (existing && (existing.subjectId || null) === (subject ? subject.id : null)) {
      throw errors.conflict('این مبحث قبلاً ثبت شده است.');
    }
    return this.topics.save({
      subjectId: subject ? subject.id : null,
      name,
      normalized,
      createdBy: body?.createdBy ? String(body.createdBy) : null,
      active: true
    });
  }

  async updateTopic(id: string, body: any) {
    const row = await this.topics.findOne({ where: { id } });
    if (!row) throw errors.notFound('مبحث پیدا نشد.');
    const patch: Partial<TaxonomyTopic> = {};
    if (body?.name != null) {
      const name = this.assertName(body.name, 'نام مبحث', 160);
      const normalized = tax.normalizeTopic(name);
      if (!normalized) throw errors.validation('نام مبحث معتبر نیست.');
      if (normalized !== row.normalized) {
        const clash = await this.topics.findOne({ where: { normalized } });
        if (clash && clash.id !== row.id && (clash.subjectId || null) === (row.subjectId || null)) {
          throw errors.conflict('مبحثی با این نام وجود دارد.');
        }
        await this.rewriteQuestionField('topic', row.name, name);
        patch.name = name;
        patch.normalized = normalized;
      }
    }
    if (body?.active != null) patch.active = body.active === true;
    await this.topics.update({ id }, patch);
    return this.topics.findOneOrFail({ where: { id } });
  }

  async createField(body: any) {
    const name = this.assertName(body?.name, 'نام رشته', 120);
    const branch = String(body?.branch || '').trim().slice(0, 60);
    const existing = await this.resolveField(name, branch);
    if (existing) throw errors.conflict('این رشته در همین شاخه قبلاً ثبت شده است.');
    const position = Number.isFinite(Number(body?.position)) ? Number(body.position) : 900;
    return this.fields.save({ name, branch, position, active: true });
  }

  async updateField(id: string, body: any) {
    const row = await this.fields.findOne({ where: { id } });
    if (!row) throw errors.notFound('رشته پیدا نشد.');
    const patch: Partial<TaxonomyField> = {};
    if (body?.name != null) {
      const name = this.assertName(body.name, 'نام رشته', 120);
      if (name !== row.name) {
        const clash = await this.resolveField(name, row.branch);
        if (clash && clash.id !== row.id) throw errors.conflict('رشته‌ای با این نام در این شاخه وجود دارد.');
        await this.rewriteQuestionField('field', row.name, name);
        patch.name = name;
      }
    }
    if (body?.branch != null) patch.branch = String(body.branch).trim().slice(0, 60);
    if (body?.position != null && Number.isFinite(Number(body.position))) patch.position = Number(body.position);
    if (body?.active != null) patch.active = body.active === true;
    await this.fields.update({ id }, patch);
    return this.fields.findOneOrFail({ where: { id } });
  }

  /**
   * Renaming a catalog entry rewrites the matching questions too, so a rename
   * never orphans old questions. Only exact old values are touched.
   */
  private async rewriteQuestionField(field: string, oldValue: string, newValue: string, subjectName?: string) {
    const params: any[] = [oldValue];
    let where = `payload->>'${field}' = $1`;
    if (subjectName) {
      params.push(tax.normalizeTopic(subjectName));
      where += ` AND payload->>'subjectKey' = $2`;
    }
    const rows: Array<{ id: string; payload: any }> = await this.questions.query(
      `SELECT id, payload FROM questions WHERE ${where}`,
      params
    );
    for (const row of rows) {
      const next = Object.assign({}, row.payload || {}, { [field]: newValue });
      Object.assign(next, tax.classification(next));
      await this.questions.query(`UPDATE questions SET payload = $1::jsonb, search_text = $2 WHERE id = $3`, [
        JSON.stringify(next),
        tax.searchText(next),
        row.id
      ]);
    }
  }
}
