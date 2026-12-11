import { DataSource, In } from 'typeorm';
import { ClassRoom, Student, StudentEnrollment, TeacherProfile, Workspace } from '../../database/entities';
import { errors } from '../../common/errors';
import {
  encryptNationalCode,
  lastFour,
  maskNationalCode,
  nationalCodeHmac,
  normalizeNationalCode
} from './national-code';

/** One active membership of a global student. */
export interface StudentContext {
  workspaceId: string;
  classId: string | null;
}

/**
 * Every workspace a student may act in: active enrollments plus the legacy
 * single-workspace columns, deduplicated by workspace.
 */
export async function studentContexts(dataSource: DataSource, studentId: string): Promise<StudentContext[]> {
  const student = await dataSource.getRepository(Student).findOne({ where: { id: studentId } });
  if (!student) return [];
  const enrollments = await dataSource
    .getRepository(StudentEnrollment)
    .find({ where: { studentId, status: 'active' } });
  const contexts = new Map<string, StudentContext>();
  for (const enrollment of enrollments) {
    contexts.set(enrollment.workspaceId, { workspaceId: enrollment.workspaceId, classId: enrollment.classId });
  }
  if (student.workspaceId && !contexts.has(student.workspaceId)) {
    contexts.set(student.workspaceId, { workspaceId: student.workspaceId, classId: student.classId });
  }
  return Array.from(contexts.values());
}

/** The context a student holds for one workspace, or null when they have none. */
export function contextFor(contexts: StudentContext[], workspaceId: string): StudentContext | null {
  return contexts.find((context) => context.workspaceId === workspaceId) || null;
}

/**
 * An assignment/game is visible only inside a workspace the student belongs to,
 * and only when it targets the student directly or one of their classes.
 */
export function eligibleFor(
  target: { workspaceId: string; studentId?: string | null; classId?: string | null; studentIds?: string[]; classIds?: string[] },
  studentId: string,
  contexts: StudentContext[]
): boolean {
  return contexts.some((context) => {
    if (context.workspaceId !== target.workspaceId) return false;
    if (target.studentId !== undefined) {
      return target.studentId === studentId || (!!target.classId && target.classId === context.classId);
    }
    const studentIds = Array.isArray(target.studentIds) ? target.studentIds : [];
    const classIds = Array.isArray(target.classIds) ? target.classIds : [];
    return studentIds.includes(studentId) || (!!context.classId && classIds.includes(context.classId));
  });
}

/**
 * Every student who belongs to a workspace: active memberships plus the legacy
 * single-workspace rows. Used wherever a teacher targets students by id.
 */
export async function workspaceStudentIds(dataSource: DataSource, workspaceId: string): Promise<Set<string>> {
  const ids = new Set<string>();
  const enrollments = await dataSource
    .getRepository(StudentEnrollment)
    .find({ where: { workspaceId, status: 'active' } });
  for (const row of enrollments) ids.add(row.studentId);
  const legacy = await dataSource.getRepository(Student).find({ where: { workspaceId } });
  for (const row of legacy) ids.add(row.id);
  return ids;
}

export async function findStudentByNationalCode(dataSource: DataSource, nationalCode: string): Promise<Student | null> {
  const hmac = nationalCodeHmac(normalizeNationalCode(nationalCode));
  return dataSource.getRepository(Student).findOne({ where: { nationalCodeHmac: hmac } });
}

/**
 * Stores a validated national code on a student. A code already used by another
 * account is refused with a neutral message that never confirms existence.
 */
export async function assignNationalCode(dataSource: DataSource, studentId: string, nationalCode: string): Promise<void> {
  const hmac = nationalCodeHmac(normalizeNationalCode(nationalCode));
  const existing = await dataSource.getRepository(Student).findOne({ where: { nationalCodeHmac: hmac } });
  if (existing && existing.id !== studentId) throw errors.conflict('ثبت این کد ملی ممکن نیست.');
  // The identity is global across roles: a teacher account may not already own
  // the same national code.
  const teacherAccount = await dataSource.getRepository(TeacherProfile).findOne({ where: { nationalCodeHmac: hmac } });
  if (teacherAccount) throw errors.conflict('ثبت این کد ملی ممکن نیست.');
  await dataSource.getRepository(Student).update(
    { id: studentId },
    {
      nationalCodeHmac: hmac,
      nationalCodeEnc: encryptNationalCode(normalizeNationalCode(nationalCode)),
      nationalCodeLast4: lastFour(nationalCode),
      updatedAt: new Date()
    }
  );
}

/** The only student shape a list or export may carry: masked, never raw. */
export function publicStudentShape(student: Student) {
  return {
    id: student.id,
    fullName: student.fullName,
    status: student.status,
    nationalCodeMasked: maskNationalCode(student.nationalCodeLast4),
    hasNationalCode: !!student.nationalCodeHmac,
    lastLoginAt: student.lastLoginAt,
    createdAt: student.createdAt,
    updatedAt: student.updatedAt
  };
}

export interface EnrollmentView {
  id: string;
  workspaceId: string;
  workspaceName: string;
  workspaceSlug: string;
  classId: string | null;
  className: string;
  localCode: string | null;
  status: string;
}

/**
 * Every membership the student can see: active ones they may act in, plus the
 * requests still waiting for a teacher and the ones a teacher declined. Only an
 * `active` row grants access; the others exist so the student panel can show
 * their real state.
 */
export async function listEnrollments(dataSource: DataSource, studentId: string): Promise<EnrollmentView[]> {
  const rank: Record<string, number> = { active: 0, pending: 1, rejected: 2 };
  const rows = (
    await dataSource
      .getRepository(StudentEnrollment)
      .find({ where: { studentId, status: In(['active', 'pending', 'rejected']) }, order: { createdAt: 'ASC' } })
  ).sort((a, b) => (rank[a.status] || 0) - (rank[b.status] || 0));
  if (!rows.length) return [];
  const workspaces = await dataSource.getRepository(Workspace).findByIds(rows.map((row) => row.workspaceId));
  const classIds = rows.map((row) => row.classId).filter((id): id is string => !!id);
  const classes = classIds.length ? await dataSource.getRepository(ClassRoom).findByIds(classIds) : [];
  const workspaceById = new Map(workspaces.map((row) => [row.id, row]));
  const classById = new Map(classes.map((row) => [row.id, row]));
  return rows.map((row) => ({
    id: row.id,
    workspaceId: row.workspaceId,
    workspaceName: workspaceById.get(row.workspaceId)?.name || '',
    workspaceSlug: workspaceById.get(row.workspaceId)?.slug || '',
    classId: row.classId,
    className: row.classId ? classById.get(row.classId)?.name || '' : '',
    localCode: row.localCode,
    status: row.status
  }));
}
