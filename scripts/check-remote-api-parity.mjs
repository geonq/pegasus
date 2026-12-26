import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// 92b138e6: the local preload gained onSessionTranscriptDelta (fb086182) but the remote client never
// named it, so its Proxy fell through to the silent `on*` no-op and Mac chats stopped streaming.
// Every PiDesktopApi method the local preload exposes must be named in the remote client (a set,
// a `property ===` branch) or listed below as knowingly unavailable on a remote client.

export const LOCAL_PRELOAD = "apps/desktop/electron/preload.ts";
export const REMOTE_PRELOAD = "apps/desktop/electron/remote/remote-desktop-client-preload.ts";

/**
 * Methods the remote client leaves to its fallback (events: never fire; calls: throw "not
 * available in remote desktop mode"). Baseline taken at 2729b127; shrink it, never grow it
 * without deciding the method really has no remote meaning.
 */
export const REMOTE_UNAVAILABLE = new Set(
  `platform versions listExtensionViews openExtensionView sendExtensionViewMessage closeExtensionView
  onExtensionViewMessage onExtensionViewCatalogChanged onExtensionViewOpenFile runExtensionAction
  onCommand onWorkspacePicked onClipboardImagePasted addWorkspacePath pickWorkspace renameWorkspace
  removeWorkspace reorderWorkspaces reorderPinnedSessions openWorkspaceInFinder mapWorkspace
  onAtlasRebuilt createWorktree removeWorktree approveWorktreeSetup openSkillInFinder
  openExtensionInFinder syncCurrentWorkspace renameSession setSessionSnoozed forkThread
  sendChildThreadFollowUp setChildSupervisionLoop createScheduledTask updateScheduledTask
  deleteScheduledTask beginScheduledTaskInterview setWorkspaceDescription refreshRuntime
  setModelSettingsScopeMode loginProvider logoutProvider setProviderApiKey listCustomProviders
  setCustomProvider deleteCustomProvider probeCustomProviderModels setEnableSkillCommands
  setSkillEnabled setExtensionEnabled setResourcePlacement setProjectResourceEnabled listMcpServers
  addMcpServer removeMcpServer setMcpServerEnabled setCodemodeAlwaysOn setNotificationPreferences
  setIntegratedTerminalShell listQuickCommands saveQuickCommand deleteQuickCommand runQuickCommand
  getNotificationPermissionStatus requestNotificationPermission openSystemNotificationSettings
  onNotificationPermissionStatusChanged attachComposerFolders getSessionTree navigateSessionTree
  getHostStatus getPhoneAccess pairPhone revokePhone getPhoneNotifications setPhoneNotifications
  sendPhoneTestNotification restartApp revealWorkspaceFile getChangedFiles getFileDiff stageFile
  redeemLimitReset`
    .split(/\s+/)
    .filter(Boolean),
);

export function localApiMethods(text) {
  const source = ts.createSourceFile(LOCAL_PRELOAD, text, ts.ScriptTarget.Latest, true);
  let names;
  (function visit(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "localPiDesktopApi"
    ) {
      let init = node.initializer;
      while (init && (ts.isSatisfiesExpression(init) || ts.isAsExpression(init)))
        init = init.expression;
      if (init && ts.isObjectLiteralExpression(init))
        names = init.properties.flatMap((property) =>
          property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
            ? [property.name.text]
            : [],
        );
    }
    ts.forEachChild(node, visit);
  })(source);
  if (!names) throw new Error(`${LOCAL_PRELOAD}: no \`const localPiDesktopApi = {...}\` found.`);
  return names;
}

export function remoteNames(text) {
  const source = ts.createSourceFile(REMOTE_PRELOAD, text, ts.ScriptTarget.Latest, true);
  const names = new Set();
  (function visit(node) {
    if (ts.isStringLiteralLike(node)) names.add(node.text);
    ts.forEachChild(node, visit);
  })(source);
  return names;
}

export function remoteParityErrors(localText, remoteText, unavailable = REMOTE_UNAVAILABLE) {
  const remote = remoteNames(remoteText);
  const errors = [];
  for (const name of localApiMethods(localText)) {
    if (remote.has(name) || unavailable.has(name)) continue;
    errors.push(
      `${REMOTE_PRELOAD}: PiDesktopApi.${name} is exposed by ${LOCAL_PRELOAD} but the remote client never names it, so a Mac client silently gets ${
        name.startsWith("on") ? "a listener that never fires" : "a call that throws"
      } (see 92b138e6). Add "${name}" to REMOTE_METHODS, PASS_THROUGH_METHODS or LOCAL_METHODS (or a \`property === "${name}"\` branch); if it truly has no remote meaning, add it to REMOTE_UNAVAILABLE in scripts/check-remote-api-parity.mjs.`,
    );
  }
  for (const name of unavailable) {
    if (remote.has(name))
      errors.push(
        `scripts/check-remote-api-parity.mjs: "${name}" is handled by the remote client now; remove it from REMOTE_UNAVAILABLE.`,
      );
  }
  return errors;
}

export function checkRemoteApiParity(root) {
  return remoteParityErrors(
    readFileSync(resolve(root, LOCAL_PRELOAD), "utf8"),
    readFileSync(resolve(root, REMOTE_PRELOAD), "utf8"),
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = checkRemoteApiParity(process.cwd());
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else console.log("Remote desktop API parity passed.");
}
