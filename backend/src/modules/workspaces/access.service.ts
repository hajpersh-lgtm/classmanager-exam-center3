import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { TeacherProfile, User, Workspace, WorkspaceMembership } from '../../database/entities';
import { errors } from '../../common/errors';
import { teacherProfileComplete } from '../auth/teacher-profile';

export interface MembershipContext {
  workspace: Workspace;
  role: string;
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
  private async assertProfileComplete(userId: string) {
    const profile = await this.teacherProfiles.findOne({ where: { userId } });
    if (teacherProfileComplete(profile)) return;
    // The platform administrator keeps full access regardless of their own
    // profile, so promoting a teacher never locks the installation.
    const user = await this.users.findOne({ where: { id: userId } });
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

  async requireMember(userId: string, workspaceId: string): Promise<MembershipContext> {
    const workspace = await this.workspaces.findOne({ where: { id: workspaceId } });
    if (!workspace) throw errors.notFound('فضای کاری پیدا نشد.');
    if (workspace.ownerUserId === userId) {
      await this.assertProfileComplete(userId);
      return { workspace, role: 'owner' };
    }
    const membership = await this.memberships.findOne({ where: { workspaceId, userId, status: 'active' } });
    if (!membership) throw errors.forbidden('به این فضای کاری دسترسی ندارید.');
    await this.assertProfileComplete(userId);
    return { workspace, role: membership.role };
  }

  async requireManager(userId: string, workspaceId: string): Promise<MembershipContext> {
    const ctx = await this.requireMember(userId, workspaceId);
    if (!['owner', 'teacher'].includes(ctx.role)) throw errors.forbidden('این عملیات نیازمند دسترسی مدیریتی است.');
    return ctx;
  }

  /** A student may only ever act inside their own workspace. */
  requireStudentWorkspace(studentWorkspaceId: string, workspaceId: string) {
    if (studentWorkspaceId !== workspaceId) throw errors.forbidden();
  }
}
