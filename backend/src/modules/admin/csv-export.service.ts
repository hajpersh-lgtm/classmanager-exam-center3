import { Injectable } from '@nestjs/common';
import { DataSource, In } from 'typeorm';
import { Question, User, Workspace } from '../../database/entities';
import { AuditService } from '../audit/audit.service';
import { shared } from '../../shared/engine';
import { EXPORT_MAX_ROWS } from '../../common/pagination';
import { PlatformAdminService } from './admin.service';
import { StudentAdminService } from './student-admin.service';
import { PERMISSIONS } from './permissions';

/**
 * Server-side CSV export for the admin panel.
 *
 * Rules this service enforces for every export:
 *
 *  - the caller's permission is checked before a single row is read (the list
 *    methods call `requireSuperAdmin`; the controller also declares the
 *    permission), so an export can never widen what a role may see;
 *  - every export is written to `audit_events` with the row count and the
 *    non-sensitive filters — never the search text, which may be a national
 *    code;
 *  - only explicit columns are emitted, so a password hash, token, national
 *    code ciphertext/HMAC or session field cannot leak by accident;
 *  - student national codes are always masked to the last four digits;
 *  - the row count is capped and the response says whether it was truncated;
 *  - CSV formula injection is neutralised (a cell starting with = + - @ or a
 *    control character is prefixed with an apostrophe).
 */
export const CSV_MAX_ROWS = EXPORT_MAX_ROWS;

export interface CsvColumn {
  key: string;
  label: string;
}

export interface CsvExportResult {
  csv: string;
  filename: string;
  rowCount: number;
  truncated: boolean;
}

/**
 * Neutralises spreadsheet formula injection and quotes a field when it needs
 * it. The leading apostrophe is the documented spreadsheet escape for a cell
 * that must be read as text, not executed as a formula.
 */
export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  // Control characters (except the tab/newline we quote below) are removed.
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  if (/^[\s]*[=+\-@]/.test(text) || /^[\t\r]/.test(text)) text = "'" + text;
  if (/[",\r\n]/.test(text) || /^\s|\s$/.test(text)) return '"' + text.replace(/"/g, '""') + '"';
  return text;
}

/**
 * A date column in an export is read by a human in Excel, so it is written in
 * Jalali — the only calendar the product shows. Only the cell is formatted: the
 * stored instant in the database stays exactly as it was.
 */
export function csvTimestamp(value: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  const text = shared.util.formatDateTime(value);
  return text === '—' ? '' : text;
}

export function buildCsv(columns: CsvColumn[], rows: Record<string, unknown>[], maxRows = CSV_MAX_ROWS): { csv: string; rowCount: number; truncated: boolean } {
  const limited = rows.slice(0, maxRows);
  const lines = [columns.map((column) => csvCell(column.label)).join(',')];
  for (const row of limited) {
    lines.push(columns.map((column) => csvCell(row[column.key])).join(','));
  }
  // The BOM makes Excel read the Persian text as UTF-8 instead of mojibake.
  return { csv: '\uFEFF' + lines.join('\r\n') + '\r\n', rowCount: limited.length, truncated: rows.length > limited.length };
}

@Injectable()
export class CsvExportService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly admin: PlatformAdminService,
    private readonly studentDirectory: StudentAdminService,
    private readonly audit: AuditService
  ) {}

  private async record(actorId: string, action: string, result: { rowCount: number; truncated: boolean }, filters: Record<string, unknown>) {
    await this.audit.record({
      actorUserId: actorId,
      action,
      entity: 'export',
      metadata: { rows: result.rowCount, truncated: result.truncated, filters }
    });
  }

  async teachers(actorId: string, query: Record<string, string>): Promise<CsvExportResult> {
    const page = await this.admin.listTeachers(actorId, { ...query, page: '1', pageSize: String(CSV_MAX_ROWS) }, { maxPageSize: CSV_MAX_ROWS });
    const built = buildCsv(
      [
        { key: 'id', label: 'شناسه' },
        { key: 'name', label: 'نام' },
        { key: 'email', label: 'ایمیل' },
        { key: 'username', label: 'نام کاربری' },
        { key: 'schoolName', label: 'مدرسه' },
        { key: 'status', label: 'وضعیت' },
        { key: 'workspace', label: 'فضای کاری' },
        { key: 'classes', label: 'کلاس‌ها' },
        { key: 'students', label: 'دانش‌آموزان' },
        { key: 'createdAt', label: 'تاریخ ثبت' },
        { key: 'lastLoginAt', label: 'آخرین ورود' }
      ],
      page.items.map((row: any) => ({
        id: row.id,
        name: row.name,
        email: row.email,
        username: row.username || '',
        schoolName: row.schoolName || '',
        status: row.status,
        workspace: row.workspace ? row.workspace.name : '',
        classes: row.counts ? row.counts.classes : 0,
        students: row.counts ? row.counts.students : 0,
        createdAt: csvTimestamp(row.createdAt),
        lastLoginAt: csvTimestamp(row.lastLoginAt)
      }))
    );
    // The search text is deliberately not recorded: it may be a national code.
    await this.record(actorId, 'admin.export.teachers', built, {
      status: String(query?.status || ''),
      hasSearch: !!String(query?.q || '').trim()
    });
    return { ...built, filename: 'teachers.csv' };
  }

  async students(actorId: string, query: Record<string, string>): Promise<CsvExportResult> {
    // The same membership-aware directory the panel uses, so the export can
    // never show a wider set than the screen the administrator is looking at.
    const page = await this.studentDirectory.directory(actorId, { ...query, page: '1', pageSize: String(CSV_MAX_ROWS) }, { maxPageSize: CSV_MAX_ROWS });
    const built = buildCsv(
      [
        { key: 'id', label: 'شناسه' },
        { key: 'fullName', label: 'نام کامل' },
        { key: 'nationalCodeMasked', label: 'کد ملی (ماسک‌شده)' },
        { key: 'status', label: 'وضعیت' },
        { key: 'enrollmentCount', label: 'تعداد عضویت' },
        { key: 'lastLoginAt', label: 'آخرین ورود' },
        { key: 'createdAt', label: 'تاریخ ثبت' }
      ],
      page.items.map((row: any) => ({
        id: row.id,
        fullName: row.fullName,
        // Only the masked form ever leaves the API, including in exports.
        nationalCodeMasked: row.nationalCodeMasked || '',
        status: row.status,
        enrollmentCount: row.enrollmentCount || 0,
        lastLoginAt: csvTimestamp(row.lastLoginAt),
        createdAt: csvTimestamp(row.createdAt)
      }))
    );
    await this.record(actorId, 'admin.export.students', built, {
      status: String(query?.status || ''),
      hasSearch: !!String(query?.q || '').trim()
    });
    return { ...built, filename: 'students.csv' };
  }

  async questions(actorId: string, query: Record<string, string>): Promise<CsvExportResult> {
    // The same authorisation and filters as the admin question list.
    await this.admin.requirePermission(actorId, PERMISSIONS.CONTENT_MANAGE);
    const qb = this.dataSource.getRepository(Question).createQueryBuilder('q');
    const status = String(query?.status || 'active');
    if (status !== 'all') qb.andWhere('q.status = :status', { status });
    const workspaceId = String(query?.workspaceId || '').trim();
    if (workspaceId) qb.andWhere('q.workspace_id = :workspaceId', { workspaceId });
    const visibility = String(query?.visibility || '').trim();
    if (['private', 'shared'].includes(visibility)) qb.andWhere('q.visibility = :visibility', { visibility });
    const text = shared.taxonomy.normalizeTopic(query?.q || '');
    if (text) qb.andWhere('q.search_text LIKE :search', { search: `%${text}%` });
    const total = await qb.clone().getCount();
    const rows = await qb.orderBy('q.updated_at', 'DESC').take(CSV_MAX_ROWS).getMany();

    const owners = await this.questionOwners(rows.map((row) => row.workspaceId));
    const built = buildCsv(
      [
        { key: 'text', label: 'متن سؤال' },
        { key: 'type', label: 'نوع' },
        { key: 'subject', label: 'درس' },
        { key: 'grade', label: 'پایه' },
        { key: 'points', label: 'نمره' },
        { key: 'visibility', label: 'مالکیت' },
        { key: 'publishStatus', label: 'وضعیت انتشار' },
        { key: 'owner', label: 'مالک' },
        { key: 'updatedAt', label: 'آخرین تغییر' }
      ],
      rows.map((row) => {
        const payload = (row.payload || {}) as any;
        const owner = owners.get(row.workspaceId) || null;
        return {
          text: payload.text || '',
          type: row.type || '',
          subject: payload.subject || '',
          grade: payload.grade || '',
          points: Number(payload.points) > 0 ? Number(payload.points) : 1,
          visibility: row.visibility || 'private',
          publishStatus: row.publishStatus || 'private',
          owner: owner ? owner.teacherName || owner.workspaceName || '' : '',
          updatedAt: csvTimestamp(row.updatedAt)
        };
      })
    );
    // total counts every matching row; `truncated` says the export was capped.
    const truncated = total > built.rowCount;
    await this.record(actorId, 'admin.export.questions', { rowCount: built.rowCount, truncated }, {
      status,
      visibility,
      hasSearch: !!String(query?.q || '').trim()
    });
    return { ...built, truncated, filename: 'questions.csv' };
  }

  private async questionOwners(workspaceIds: string[]) {
    const ids = Array.from(new Set(workspaceIds.filter(Boolean)));
    if (!ids.length) return new Map<string, { workspaceName: string; teacherName: string }>();
    const workspaces = await this.dataSource.getRepository(Workspace).find({ where: { id: In(ids) } });
    const ownerIds = workspaces.map((row) => row.ownerUserId).filter((id): id is string => !!id);
    const users = ownerIds.length ? await this.dataSource.getRepository(User).find({ where: { id: In(ownerIds) } }) : [];
    const userById = new Map(users.map((row) => [row.id, row]));
    return new Map(
      workspaces.map((workspace) => [
        workspace.id,
        {
          workspaceName: workspace.name,
          teacherName: workspace.ownerUserId ? userById.get(workspace.ownerUserId)?.name || '' : ''
        }
      ])
    );
  }
}
