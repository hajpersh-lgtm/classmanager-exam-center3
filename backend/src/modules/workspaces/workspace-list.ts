import { Repository } from 'typeorm';
import { Workspace, WorkspaceMembership } from '../../database/entities';

/**
 * The workspaces a teacher may open, each with its effective role.
 *
 * Shared by `GET /workspaces` and the `/auth/me` bootstrap payload so both
 * answer from the same rules: an active membership or active ownership, and
 * `owner` whenever the workspace belongs to the user. The caller passes the
 * user's active memberships so a caller that already read them (the session
 * payload) never runs that query twice.
 */
export async function listWorkspacesForUser(
  workspaces: Repository<Workspace>,
  memberships: WorkspaceMembership[],
  userId: string
) {
  const ids = memberships.map((m) => m.workspaceId);
  const owned = await workspaces.find({ where: { ownerUserId: userId, status: 'active' } });
  const ownedIds = owned.map((w) => w.id);
  const all = Array.from(new Set([...ids, ...ownedIds]));
  if (!all.length) return [];
  const rows = await workspaces.findByIds(all);
  return rows.map((workspace) => ({
    ...workspace,
    role:
      workspace.ownerUserId === userId
        ? 'owner'
        : memberships.find((m) => m.workspaceId === workspace.id)?.role || 'teacher'
  }));
}
