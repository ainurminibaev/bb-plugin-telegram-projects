// С135: an employee whose folder sits inside the organization's repository works in that folder. A worktree is made
// from the repository's root, so a new thread there would not see the employee's rules, skills and files.
type Source = { hostId?: string | null; path?: string | null; isDefault?: boolean | null };
type Projects = { get(args: { projectId: string }): Promise<{ sources?: Source[] | null }> };

export type NewThreadEnvironment =
  | { type: "project-default" }
  | { type: "host"; hostId: string; workspace: { type: "unmanaged"; path: string } };

/** Where a new thread of the project opens: the project's own folder (its checkout) when the installation says so,
 * otherwise the project's default (unchanged behaviour). A project without a folder on a machine keeps the default. */
export async function newThreadEnvironment(projects: Projects, projectId: string, inCheckout: boolean):
    Promise<NewThreadEnvironment> {
  if (!inCheckout) return { type: "project-default" };
  const project = await projects.get({ projectId });
  const sources = (project.sources ?? []).filter(s => s.hostId && s.path);
  const source = sources.find(s => s.isDefault) ?? sources[0];
  return source ? { type: "host", hostId: source.hostId!, workspace: { type: "unmanaged", path: source.path! } }
    : { type: "project-default" };
}
