import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { ClassRoom, TeacherProfile, Workspace } from '../../database/entities';
import { errors } from '../../common/errors';

/**
 * How many classes one teacher may own.
 *
 * The platform policy is one active class per teacher. The exception is a
 * per-account permission the platform administrator switches on in the teacher
 * directory (`teacher_profiles.allow_multiple_classes`), which is off by default.
 *
 * A class belongs to a workspace and a workspace belongs to one teacher, so the
 * allowance of a workspace is the allowance of the teacher who owns it. That
 * keeps the rule in one place: no teacher-facing route can grant itself more
 * classes, and a colleague invited into the workspace cannot raise the limit by
 * creating a class there.
 *
 * Existing accounts that already hold more than one class are never touched:
 * the permission only decides whether another class may be *created*.
 */
export const CLASS_LIMIT_MESSAGE =
  'برای هر معلم به‌صورت پیش‌فرض یک کلاس فعال مجاز است. برای ساخت کلاس بیشتر، از مدیر کل سامانه درخواست مجوز کنید.';

export interface ClassAllowance {
  /** The owner teacher's permission; the workspace's classes belong to them. */
  allowMultipleClasses: boolean;
  /** Classes that are not archived — the number the policy counts. */
  activeClasses: number;
  /** An account that already holds more than one class keeps and manages them. */
  legacyMultiClass: boolean;
  /** Whether one more class may be created right now. */
  canCreateClass: boolean;
}

@Injectable()
export class ClassAllowanceService {
  constructor(
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>,
    @InjectRepository(ClassRoom) private readonly classes: Repository<ClassRoom>,
    @InjectRepository(TeacherProfile) private readonly profiles: Repository<TeacherProfile>
  ) {}

  /**
   * The allowance as it stands. A manager may pass its transaction so the read
   * sees the same rows the write will commit against.
   */
  async read(workspaceId: string, manager?: EntityManager): Promise<ClassAllowance> {
    const repos = manager
      ? {
          workspaces: manager.getRepository(Workspace),
          classes: manager.getRepository(ClassRoom),
          profiles: manager.getRepository(TeacherProfile)
        }
      : { workspaces: this.workspaces, classes: this.classes, profiles: this.profiles };
    const workspace = await repos.workspaces.findOne({ where: { id: workspaceId } });
    if (!workspace) throw errors.notFound('فضای کاری پیدا نشد.');
    const [profile, activeClasses] = await Promise.all([
      workspace.ownerUserId ? repos.profiles.findOne({ where: { userId: workspace.ownerUserId } }) : Promise.resolve(null),
      repos.classes.count({ where: { workspaceId, status: 'active' } })
    ]);
    const allowMultipleClasses = profile?.allowMultipleClasses === true;
    return {
      allowMultipleClasses,
      activeClasses,
      legacyMultiClass: activeClasses > 1,
      canCreateClass: allowMultipleClasses || activeClasses < 1
    };
  }

  /**
   * Runs a class creation under the policy.
   *
   * The workspace row is locked first, so two simultaneous requests for the same
   * workspace queue behind each other: the second one re-reads the class count
   * after the first has committed and is refused, instead of both passing a
   * check that ran before either insert. The lock, the count and the insert are
   * one transaction, so a failure leaves no half-applied state.
   */
  async createClass<T>(workspaceId: string, write: (manager: EntityManager) => Promise<T>): Promise<T> {
    return this.classes.manager.transaction(async (manager) => {
      const locked = await manager
        .getRepository(Workspace)
        .createQueryBuilder('workspace')
        .setLock('pessimistic_write')
        .where('workspace.id = :workspaceId', { workspaceId })
        .getOne();
      if (!locked) throw errors.notFound('فضای کاری پیدا نشد.');
      const allowance = await this.read(workspaceId, manager);
      if (!allowance.canCreateClass) {
        throw errors.conflict(CLASS_LIMIT_MESSAGE, {
          activeClasses: allowance.activeClasses,
          allowMultipleClasses: allowance.allowMultipleClasses
        });
      }
      return write(manager);
    });
  }
}
