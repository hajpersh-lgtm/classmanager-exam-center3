import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { TeacherProfile, User, Workspace, WorkspaceMembership } from '../../database/entities';
import { errors } from '../../common/errors';
import { teacherProfileComplete } from '../auth/teacher-profile';

export interface MembershipContext {
  workspace: Workspace;
  role: string;
  /** Present on the transactional gate: read from the locked account row. */
  isPlatformAdmin?: boolean;
}

/**
 * The single gate for tenant boundaries. Every workspace-scoped operation calls
 * this before touching a record; nothing relies on the client sending the right
 * workspace id.
 */
@Injectable()
export class WorkspaceAccess {
  constructor(
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>,
    @InjectRepository(WorkspaceMembership) private readonly memberships: Repository<WorkspaceMembership>,
    @InjectRepository(TeacherProfile) private readonly teacherProfiles: Repository<TeacherProfile>,
    @InjectRepository(User) private readonly users: Repository<User>
  ) {}

  /**
   * A teacher whose own profile is incomplete cannot use the workspace. The
   * check lives here because this is the single gate every workspace route
   * passes through, so the rule cannot be bypassed by calling an endpoint
   * directly. The platform administrator is exempt.
   */
  private async assertProfileCompleteWith(
    teacherProfiles: Repository<TeacherProfile>,
    users: Repository<User>,
    userId: string
  ) {
    const profile = await teacherProfiles.findOne({ where: { userId } });
    if (teacherProfileComplete(profile)) return;
    // The platform administrator keeps full access regardless of their own
    // profile, so promoting a teacher never locks the installation.
    const user = await users.findOne({ where: { id: userId } });
    if (user && user.isPlatformAdmin === true) return;
    throw errors.profileIncomplete();
  }

  async listForUser(userId: string) {
    const memberships = await this.memberships.find({ where: { userId, status: 'active' } });
    const ids = memberships.map((m) => m.workspaceId);
    const owned = await this.workspaces.find({ where: { ownerUserId: userId, status: 'active' } });
    const ownedIds = owned.map((w) => w.id);
    const all = Array.from(new Set([...ids, ...ownedIds]));
    if (!all.length) return [];
    const workspaces = await this.workspaces.findByIds(all);
    return workspaces.map((workspace) => ({
      ...workspace,
      role:
        workspace.ownerUserId === userId
          ? 'owner'
          : memberships.find((m) => m.workspaceId === workspace.id)?.role || 'teacher'
    }));
  }

  private async readMembership(
    repos: {
      workspaces: Repository<Workspace>;
      memberships: Repository<WorkspaceMembership>;
      teacherProfiles: Repository<TeacherProfile>;
      users: Repository<User>;
    },
    userId: string,
    workspaceId: string
  ): Promise<MembershipContext> {
    const workspace = await repos.workspaces.findOne({ where: { id: workspaceId } });
    if (!workspace) throw errors.notFound('فضای کاری پیدا نشد.');
    if (workspace.ownerUserId === userId) {
      await this.assertProfileCompleteWith(repos.teacherProfiles, repos.users, userId);
      return { workspace, role: 'owner' };
    }
    const membership = await repos.memberships.findOne({ where: { workspaceId, userId, status: 'active' } });
    if (!membership) throw errors.forbidden('به این فضای کاری دسترسی ندارید.');
    await this.assertProfileCompleteWith(repos.teacherProfiles, repos.users, userId);
    return { workspace, role: membership.role };
  }

  private assertManagerRole(ctx: MembershipContext): MembershipContext {
    if (!['owner', 'teacher'].includes(ctx.role)) throw errors.forbidden('این عملیات نیازمند دسترسی مدیریتی است.');
    return ctx;
  }

  async requireMember(userId: string, workspaceId: string): Promise<MembershipContext> {
    return this.readMembership(
      {
        workspaces: this.workspaces,
        memberships: this.memberships,
        teacherProfiles: this.teacherProfiles,
        users: this.users
      },
      userId,
      workspaceId
    );
  }

  async requireManager(userId: string, workspaceId: string): Promise<MembershipContext> {
    return this.assertManagerRole(await this.requireMember(userId, workspaceId));
  }

  /**
   * The manager gate re-read inside the caller's transaction, through the
   * transaction manager's repositories. A destructive operation calls this
   * under its own lock so a membership removed or a role lowered after the
   * first check cannot continue: the exact `requireManager` policy (workspace
   * owner, active membership, complete profile, `owner`/`teacher` role) is
   * applied to the transaction's view of the rows before anything is deleted.
   */
  async requireManagerInTransaction(
    manager: EntityManager,
    userId: string,
    workspaceId: string
  ): Promise<MembershipContext> {
    const workspaces = manager.getRepository(Workspace);
    const memberships = manager.getRepository(WorkspaceMembership);
    const teacherProfiles = manager.getRepository(TeacherProfile);
    const users = manager.getRepository(User);

    const workspace = await workspaces.findOne({ where: { id: workspaceId } });
    if (!workspace) throw errors.notFound('فضای کاری پیدا نشد.');

    let role: string;
    if (workspace.ownerUserId === userId) {
      role = 'owner';
    } else {
      // Lock the membership row: a concurrent removal or role change waits for
      // this transaction to finish instead of committing after the check.
      const membership = await memberships
        .createQueryBuilder('membership')
        .setLock('pessimistic_read')
        .where('membership.workspaceId = :workspaceId', { workspaceId })
        .andWhere('membership.userId = :userId', { userId })
        .andWhere('membership.status = :status', { status: 'active' })
        .getOne();
      if (!membership) throw errors.forbidden('به این فضای کاری دسترسی ندارید.');
      role = membership.role;
    }

    // Profile completion and the platform-admin flag are re-read under a share
    // lock too, so neither can change between this check and the commit.
    const profile = await teacherProfiles
      .createQueryBuilder('profile')
      .setLock('pessimistic_read')
      .where('profile.userId = :userId', { userId })
      .getOne();
    const user = await users
      .createQueryBuilder('user')
      .setLock('pessimistic_read')
      .where('user.id = :userId', { userId })
      .getOne();
    if (!user || user.status !== 'active') throw errors.unauthorized('حساب کاربری فعال نیست.');
    const isPlatformAdmin = user.isPlatformAdmin === true;
    if (!teacherProfileComplete(profile) && !isPlatformAdmin) throw errors.profileIncomplete();

    return this.assertManagerRole({ workspace, role, isPlatformAdmin });
  }

  /** A student may only ever act inside their own workspace. */
  requireStudentWorkspace(studentWorkspaceId: string, workspaceId: string) {
    if (studentWorkspaceId !== workspaceId) throw errors.forbidden();
  }
}
