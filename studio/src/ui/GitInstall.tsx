import type * as API from "../../api-types.ts";
import { ExtLink } from "./icons.tsx";

/** Creating a repository needs the GitHub App on the user's account with all repositories (connecting never installs it). */
export const canCreateRepo = (g: API.MeGit) => g.installation === "all" || g.installation === "unknown" || !g.installUrl;

/** Why "Create a new repository" can't work yet, and the way to install the app; nothing when it can. */
export function GitInstallNeeded({ g }: { g: API.MeGit }) {
  if (canCreateRepo(g)) return null;
  return (
    <div className="panel callout" role="status" id="git-install-needed">
      <p className="small">{g.installation === "none"
        ? `Cresslet isn't installed on ${g.login}'s GitHub account yet, so it can't create repositories there.`
        : `Cresslet reaches only some of ${g.login}'s repositories: creating one needs access to All repositories.`}</p>
      <p className="small">
        <ExtLink href={g.installUrl!}>{g.installation === "none" ? "Install Cresslet on GitHub" : "Allow all repositories"}</ExtLink>
        {" "}(pick {g.login}, then All repositories), then come back here.
      </p>
    </div>
  );
}
