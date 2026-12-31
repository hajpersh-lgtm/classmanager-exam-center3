import { InitialSchema1700000000000 } from './1700000000000-InitialSchema';
import { WorkspaceSettingsAndGames1700000000100 } from './1700000000100-WorkspaceSettingsAndGames';
import { QuestionBank1700000000200 } from './1700000000200-QuestionBank';
import { StudentAccounts1700000000300 } from './1700000000300-StudentAccounts';
import { QuestionTaxonomy1700000000400 } from './1700000000400-QuestionTaxonomy';
import { SuperAdmin1700000000500 } from './1700000000500-SuperAdmin';
import { EducationalGames1700000000600 } from './1700000000600-EducationalGames';
import { Html5GamePackages1700000000700 } from './1700000000700-Html5GamePackages';
import { AiInfrastructure1700000000800 } from './1700000000800-AiInfrastructure';
import { AiQuotaRefunds1700000000900 } from './1700000000900-AiQuotaRefunds';
import { ExactExamPoints1700000001000 } from './1700000001000-ExactExamPoints';
import { ResultWithdrawal1700000001100 } from './1700000001100-ResultWithdrawal';
import { AccountsAndIdentity1700000001200 } from './1700000001200-AccountsAndIdentity';
import { EnrollmentDecision1700000001300 } from './1700000001300-EnrollmentDecision';
import { TeacherProfiles1700000001400 } from './1700000001400-TeacherProfiles';
import { SharedExamBank1700000001500 } from './1700000001500-SharedExamBank';
import { SharedExamVersioning1700000001600 } from './1700000001600-SharedExamVersioning';
import { StudentPhotos1700000001700 } from './1700000001700-StudentPhotos';
import { TeacherPublicProfile1700000001800 } from './1700000001800-TeacherPublicProfile';
import { EnrollmentInactiveStatus1700000001900 } from './1700000001900-EnrollmentInactiveStatus';
import { CurriculumFields1700000002000 } from './1700000002000-CurriculumFields';
import { CurriculumFieldSubjectsBranch1700000002100 } from './1700000002100-CurriculumFieldSubjectsBranch';
import { SharedGameBankDedup1700000002200 } from './1700000002200-SharedGameBankDedup';
import { AdminFoundation1700000002300 } from './1700000002300-AdminFoundation';
import { TeacherRecovery1700000002400 } from './1700000002400-TeacherRecovery';
import { AuthEvents1700000002500 } from './1700000002500-AuthEvents';
import { StudentManagement1700000002600 } from './1700000002600-StudentManagement';
import { ContentModeration1700000002700 } from './1700000002700-ContentModeration';
import { CentralReports1700000002800 } from './1700000002800-CentralReports';
import { AuditImmutability1700000002900 } from './1700000002900-AuditImmutability';
import { PlatformOperations1700000003000 } from './1700000003000-PlatformOperations';
import { SupportNotifications1700000003100 } from './1700000003100-SupportNotifications';
import { HealthMonitoring1700000003200 } from './1700000003200-HealthMonitoring';
import { BackupRestore1700000003300 } from './1700000003300-BackupRestore';
import { CmqImportApproval1700000003400 } from './1700000003400-CmqImportApproval';
import { AiContentStudio1700000003500 } from './1700000003500-AiContentStudio';
import { AiContentStudioRunGuard1700000003600 } from './1700000003600-AiContentStudioRunGuard';
import { AiContentStudioRequestSources1700000003700 } from './1700000003700-AiContentStudioRequestSources';
import { ContentStudioAuditHardening1700000003800 } from './1700000003800-ContentStudioAuditHardening';
import { ContentStudioLicenseRightsAndSendLease1700000003900 } from './1700000003900-ContentStudioLicenseRightsAndSendLease';
import { ContentStudioContentRevision1700000004000 } from './1700000004000-ContentStudioContentRevision';
import { ContentStudioProviderCredentials1700000004100 } from './1700000004100-ContentStudioProviderCredentials';
import { CmqAutoGradeOnlyReviewMode1700000004200 } from './1700000004200-CmqAutoGradeOnlyReviewMode';
import { CmqSourceDocuments1700000004300 } from './1700000004300-CmqSourceDocuments';
import { CmqIntegrityConstraints1700000004400 } from './1700000004400-CmqIntegrityConstraints';
import { CmqQuestionRegistry1700000004500 } from './1700000004500-CmqQuestionRegistry';
import { CmqAnswerConfirmations1700000004600 } from './1700000004600-CmqAnswerConfirmations';
import { ExamNavigationProgress1700000004700 } from './1700000004700-ExamNavigationProgress';
import { ExamProctoringEvents1700000004800 } from './1700000004800-ExamProctoringEvents';
import { ExamAssignmentWindows1700000004900 } from './1700000004900-ExamAssignmentWindows';
import { PerProviderActiveCredentials1700000005000 } from './1700000005000-PerProviderActiveCredentials';
import { AiTaskRouting1700000005100 } from './1700000005100-AiTaskRouting';
import { AiProviderCircuitBreakers1700000005200 } from './1700000005200-AiProviderCircuitBreakers';
import { AiTaskSpendBudgets1700000005300 } from './1700000005300-AiTaskSpendBudgets';
import { AiExamGradingBatches1700000005400 } from './1700000005400-AiExamGradingBatches';
import { AiExamGradingBatchApproval1700000005500 } from './1700000005500-AiExamGradingBatchApproval';
import { AiProviderCostConsent1700000005600 } from './1700000005600-AiProviderCostConsent';
import { ClassAllowance1700000005700 } from './1700000005700-ClassAllowance';

/**
 * The one migration registry.
 *
 * The application (TypeOrmModule) and the `npm run migrate` runner
 * (`data-source.ts`) both read this list, so a new migration can never be
 * applied by one path and silently skipped by the other. Order is the order
 * TypeORM records and applies; never edit an applied migration, add a new one.
 */
export const MIGRATIONS = [
  InitialSchema1700000000000,
  WorkspaceSettingsAndGames1700000000100,
  QuestionBank1700000000200,
  StudentAccounts1700000000300,
  QuestionTaxonomy1700000000400,
  SuperAdmin1700000000500,
  EducationalGames1700000000600,
  Html5GamePackages1700000000700,
  AiInfrastructure1700000000800,
  AiQuotaRefunds1700000000900,
  ExactExamPoints1700000001000,
  ResultWithdrawal1700000001100,
  AccountsAndIdentity1700000001200,
  EnrollmentDecision1700000001300,
  TeacherProfiles1700000001400,
  SharedExamBank1700000001500,
  SharedExamVersioning1700000001600,
  StudentPhotos1700000001700,
  TeacherPublicProfile1700000001800,
  EnrollmentInactiveStatus1700000001900,
  CurriculumFields1700000002000,
  CurriculumFieldSubjectsBranch1700000002100,
  SharedGameBankDedup1700000002200,
  AdminFoundation1700000002300,
  TeacherRecovery1700000002400,
  AuthEvents1700000002500,
  StudentManagement1700000002600,
  ContentModeration1700000002700,
  CentralReports1700000002800,
  AuditImmutability1700000002900,
  PlatformOperations1700000003000,
  SupportNotifications1700000003100,
  HealthMonitoring1700000003200,
  BackupRestore1700000003300,
  CmqImportApproval1700000003400,
  AiContentStudio1700000003500,
  AiContentStudioRunGuard1700000003600,
  AiContentStudioRequestSources1700000003700,
  ContentStudioAuditHardening1700000003800,
  ContentStudioLicenseRightsAndSendLease1700000003900,
  ContentStudioContentRevision1700000004000,
  ContentStudioProviderCredentials1700000004100,
  CmqAutoGradeOnlyReviewMode1700000004200,
  CmqSourceDocuments1700000004300,
  CmqIntegrityConstraints1700000004400,
  CmqQuestionRegistry1700000004500,
  CmqAnswerConfirmations1700000004600,
  ExamNavigationProgress1700000004700,
  ExamProctoringEvents1700000004800,
  ExamAssignmentWindows1700000004900,
  PerProviderActiveCredentials1700000005000,
  AiTaskRouting1700000005100,
  AiProviderCircuitBreakers1700000005200,
  AiTaskSpendBudgets1700000005300,
  AiExamGradingBatches1700000005400,
  AiExamGradingBatchApproval1700000005500,
  AiProviderCostConsent1700000005600,
  ClassAllowance1700000005700
];
