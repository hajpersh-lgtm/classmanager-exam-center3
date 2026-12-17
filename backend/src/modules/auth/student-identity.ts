import { DataSource, EntityManager, In } from 'typeorm';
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
  // Every membership row is read, whatever its status: a removed, inactive or
  // rejected row must keep the legacy single-workspace column from re-opening
  // that workspace. Only an `active` row grants access.
  const enrollments = await dataSource.getRepository(StudentEnrollment).find({ where: { studentId } });
  const contexts = new Map<string, StudentContext>();
  for (const enrollment of enrollments) {
    if (enrollment.status !== 'active') continue;
    contexts.set(enrollment.workspaceId, { workspaceId: enrollment.workspaceId, classId: enrollment.classId });
  }
  // The legacy column still serves an account that was never enrolled, but it
  // may never revive a workspace this student already has a membership row in.
  // A `pending` row is a request, not a decision: redeeming an invitation for
  // the workspace the account already reaches through the legacy column must
  // not suspend that access while the teacher decides. Every decided status
  // (active, inactive, removed, rejected) still suppresses the fallback.
  const legacyOnly =
    !!student.workspaceId &&
    !enrollments.some((row) => row.workspaceId === student.workspaceId && row.status !== 'pending');
  if (legacyOnly && student.workspaceId) {
    contexts.set(student.workspaceId, { workspaceId: student.workspaceId, classId: student.classId });
  }
  return Array.from(contexts.values());
}

/** The context a student holds for one workspace, or null when they have none. */
export function contextFor(contexts: StudentContext[], workspaceId: string): StudentContext | null {
  return contexts.find((context) => context.workspaceId === workspaceId) || null;
}

/**
 * The contexts a student may actually act in: a membership whose class is set
 * and still `active` in that same workspace.
 *
 * Xdars decision 7 says a student without a valid class must not reach the
 * operational exam paths. The create/update/import paths already refuse to
 * produce a class-less account, but legacy rows and archived classes still
 * exist in the database, and a direct `studentId` target reaches a membership
 * whose class is null. This filter is the one place that boundary is decided,
 * so every operational path answers the same way: an active membership alone is
 * not enough, the class has to be valid too.
 *
 * Nothing here deletes or rewrites a row — an invalid context is only dropped
 * from the operational view, so the data stays exactly as it was.
 */
export async function operationalContexts(
  dataSource: DataSource,
  contexts: StudentContext[]
): Promise<StudentContext[]> {
  const classIds = Array.from(new Set(contexts.map((context) => context.classId).filter((id): id is string => !!id)));
  if (!classIds.length) return [];
  const rows = await dataSource.getRepository(ClassRoom).find({ where: { id: In(classIds), status: 'active' } });
  // A class counts only in the workspace that owns it, so a stale class id can
  // never widen access across tenants.
  const activeClassWorkspace = new Map(rows.map((row) => [row.id, row.workspaceId]));
  return contexts.filter((context) => !!context.classId && activeClassWorkspace.get(context.classId) === context.workspaceId);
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
  // Every decided row for this workspace is read, whatever its status: a removed
  // or inactive membership must not put the student back on the roster through
  // the legacy single-workspace column. A `pending` row is only a request, so it
  // neither adds the student nor hides the legacy row they still belong to while
  // the teacher decides.
  const memberships = await dataSource.getRepository(StudentEnrollment).find({ where: { workspaceId } });
  const enrolled = new Set<string>();
  for (const row of memberships) {
    if (row.status === 'pending') continue;
    enrolled.add(row.studentId);
    if (row.status === 'active') ids.add(row.studentId);
  }
  const legacy = await dataSource.getRepository(Student).find({ where: { workspaceId } });
  for (const row of legacy) if (!enrolled.has(row.id)) ids.add(row.id);
  return ids;
}

/**
 * Drops the legacy single-workspace pointer once its membership is removed, so
 * `students.workspace_id` cannot keep naming a workspace the student no longer
 * belongs to. The global account and every other membership stay untouched, and
 * a pointer that already moved elsewhere is left alone.
 */
export async function clearLegacyWorkspaceLink(
  runner: DataSource | EntityManager,
  studentId: string,
  workspaceId: string | null
): Promise<void> {
  if (!workspaceId) return;
  await runner
    .getRepository(Student)
    .update({ id: studentId, workspaceId }, { workspaceId: null, classId: null, updatedAt: new Date() });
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
