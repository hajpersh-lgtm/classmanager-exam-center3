import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';

import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { isUuid } from '../../common/uuid';
import { AuditService } from '../audit/audit.service';
import { ExamBankService } from './exam-bank.service';

function teacherOnly(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden('این بخش فقط برای حساب معلم در دسترس است.');
  return principal.userId;
}

/**
 * Persian messages for the bank's own refusals. The service throws stable
 * codes so the controller — not the service — decides the wording.
 */
function bankError(error: any): never {
  const code = error && error.message ? String(error.message) : '';
  if (code === 'EXAM_NOT_FOUND') throw errors.notFound('آزمون انتخاب‌شده در این فضای کاری پیدا نشد.');
  if (code === 'EXAM_EMPTY') throw errors.validation('آزمون بدون سؤال قابل انتشار در بانک همکاران نیست.');
  if (code === 'QUESTION_MISSING') throw errors.validation('یکی از سؤال‌های آزمون در بانک سؤال موجود نیست.');
  if (code === 'SHARED_NOT_FOUND') throw errors.notFound('آزمون اشتراکی پیدا نشد.');
  if (code === 'NOT_OWNER') throw errors.forbidden('فقط طراح همین آزمون می‌تواند نسخه جدید منتشر کند.');
  if (code === 'FORBIDDEN') throw errors.forbidden('اجازه انجام این عملیات را ندارید.');
  if (code === 'WORKSPACE_REQUIRED') throw errors.validation('فضای کاری مشخص نشده است.');
  if (code === 'ALREADY_IMPORTED') throw errors.conflict('این آزمون را قبلاً در این فضای کاری دریافت کرده‌اید.');
  if (code === 'VERSION_NOT_FOUND') throw errors.notFound('نسخه موردنظر پیدا نشد.');
  if (code === 'COPY_NOT_FOUND') throw errors.notFound('نسخه دریافتی پیدا نشد.');
  if (code === 'NO_PENDING_VERSION') throw errors.conflict('نسخه جدیدی برای این آزمون در انتظار تأیید نیست.');
  throw error;
}

@Controller()
@UseGuards(SessionGuard)
export class SharedExamsController {
  constructor(
    private readonly bank: ExamBankService,
    private readonly audit: AuditService
  ) {}

  // ------------------------------------------------------------- publishing

  /** The templates this teacher published, with import counts and versions. */
  @Get('workspaces/:workspaceId/shared-exams')
  async mine(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string) {
    const userId = teacherOnly(principal);
    return this.bank.listMine(userId, workspaceId);
  }

  @Post('workspaces/:workspaceId/shared-exams')
  async publish(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const userId = teacherOnly(principal);
    const result = await this.bank.publish(userId, workspaceId, body).catch(bankError);
    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'shared_exam.published',
      entity: 'shared_exam',
      entityId: result.id,
      metadata: { sourceExamId: body?.examId || '', status: result.status }
    });
    return result;
  }

  /** The colleague bank: published templates, filtered and searchable. */
  @Get('shared-exams')
  async browse(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, any>) {
    const userId = teacherOnly(principal);
    return this.bank.list(userId, query).catch(bankError);
  }

  @Get('shared-exams/:id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Query() query: Record<string, any>) {
    const userId = teacherOnly(principal);
    if (!isUuid(id)) throw errors.notFound('آزمون اشتراکی پیدا نشد.');
    return this.bank.detail(userId, id, String(query?.workspaceId || '')).catch(bankError);
  }

  @Get('shared-exams/:id/versions/:version')
  async version(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('version') version: string
  ) {
    const userId = teacherOnly(principal);
    if (!isUuid(id)) throw errors.notFound('نسخه موردنظر پیدا نشد.');
    return this.bank.versionContent(userId, id, Number(version)).catch(bankError);
  }

  @Post('shared-exams/:id/versions')
  async publishVersion(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Query() body: any) {
    const userId = teacherOnly(principal);
    if (!isUuid(id)) throw errors.notFound('آزمون اشتراکی پیدا نشد.');
    const result = await this.bank.addVersion(userId, id, body || {}).catch(bankError);
    await this.audit.record({
      workspaceId: result.workspaceId,
      actorUserId: userId,
      action: 'shared_exam.version_published',
      entity: 'shared_exam',
      entityId: id,
      metadata: { version: result.currentVersion }
    });
    return result;
  }

  @Post('shared-exams/:id/withdraw')
  async withdraw(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const userId = teacherOnly(principal);
    if (!isUuid(id)) throw errors.notFound('آزمون اشتراکی پیدا نشد.');
    const result = await this.bank.withdraw(userId, id).catch(bankError);
    await this.audit.record({ actorUserId: userId, action: 'shared_exam.withdrawn', entity: 'shared_exam', entityId: id });
    return result;
  }

  /** Imports the current version as a personal draft in the receiver's workspace. */
  @Post('shared-exams/:id/import')
  async importCopy(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const userId = teacherOnly(principal);
    if (!isUuid(id)) throw errors.notFound('آزمون اشتراکی پیدا نشد.');
    const workspaceId = String(body?.workspaceId || '');
    const copy = await this.bank.importCopy(userId, id, workspaceId).catch(bankError);
    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'shared_exam.imported',
      entity: 'shared_exam',
      entityId: id,
      metadata: { version: copy.version, examId: copy.examId }
    });
    return copy;
  }

  @Post('shared-exams/:id/versions')
  async addVersion(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const userId = teacherOnly(principal);
    if (!isUuid(id)) throw errors.notFound('آزمون اشتراکی پیدا نشد.');
    const result = await this.bank.addVersion(userId, id, body).catch(bankError);
    await this.audit.record({
      workspaceId: String(body?.workspaceId || ''),
      actorUserId: userId,
      action: 'shared_exam.version_published',
      entity: 'shared_exam',
      entityId: id,
      metadata: { version: result.currentVersion }
    });
    return result;
  }

  /** The copies this workspace holds, with any offered newer version. */
  @Get('workspaces/:workspaceId/shared-exam-copies')
  async copies(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string) {
    const userId = teacherOnly(principal);
    return this.bank.listCopies(userId, workspaceId).catch(bankError);
  }

  @Post('shared-exam-copies/:id/accept')
  async accept(@CurrentPrincipal() principal: Principal, @Param('id') copyId: string) {
    const userId = teacherOnly(principal);
    if (!isUuid(copyId)) throw errors.notFound('دریافت آزمون پیدا نشد.');
    const result = await this.bank.acceptVersion(userId, copyId).catch(bankError);
    await this.audit.record({
      actorUserId: userId,
      action: 'shared_exam.version_accepted',
      entity: 'shared_exam_copy',
      entityId: copyId,
      metadata: { examId: result.examId, replaced: result.replaced }
    });
    return result;
  }

  @Post('shared-exam-copies/:id/dismiss')
  async dismiss(@CurrentPrincipal() principal: Principal, @Param('id') copyId: string) {
    const userId = teacherOnly(principal);
    if (!isUuid(copyId)) throw errors.notFound('دریافت آزمون پیدا نشد.');
    const result = await this.bank.dismissVersion(userId, copyId).catch(bankError);
    await this.audit.record({
      actorUserId: userId,
      action: 'shared_exam.version_declined',
      entity: 'shared_exam_copy',
      entityId: copyId
    });
    return result;
  }
}
