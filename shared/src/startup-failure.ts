// Mirrors the SDK's `SDKStartupFailureReason`; an unknown reason still renders through the fallback below.
export type StartupFailureReason =
  | 'org_pin_api_key_conflict'
  | 'provider_not_allowed'
  | 'org_verify_failed'
  | 'org_pin_mismatch'
  | 'managed_settings_invalid'
  | 'remote_settings_required_unavailable'
  | 'gateway_signin_required'
  | 'gateway_access_denied'
  | 'proxy_invalid'
  | 'temp_dir_unusable'
  | 'cwd_unavailable'
  | 'shell_tool_missing'
  | 'session_held_by_background'
  | 'worktree_resume_refused'
  | 'worktree_unverified'
  | 'cli_version_too_old'
  | 'bypass_root'
  | 'org_config_required_unavailable'
  | 'org_config_refused'
  | 'sandbox_required_unavailable'
  | 'initialize_not_first'
  | 'config_file_invalid'
  | 'managed_settings_not_delivered'
  | 'initialize_fields_not_delivered'
  | 'sideload_flags_disabled'
  | 'resume_target_not_found'
  | 'consumer_terms_review_in_terminal'
  | 'consumer_terms_accept_on_web';

const MESSAGES: Record<StartupFailureReason, string> = {
  org_pin_api_key_conflict:
    'Your organization requires a Claude account sign-in, but an API key is configured. Switch this session to a sign-in provider.',
  provider_not_allowed: 'Your organization does not allow this API provider. Switch to an allowed provider.',
  org_verify_failed:
    "Could not verify your sign-in's organization. Check the network, or sign in again if the token was revoked.",
  org_pin_mismatch:
    'This sign-in belongs to an organization your managed settings do not allow. Sign in with an allowed account.',
  managed_settings_invalid:
    'Managed settings are invalid or leave no allowed model. Ask an admin to fix the managed policy.',
  remote_settings_required_unavailable: 'Settings your organization requires could not be loaded. Try again shortly.',
  gateway_signin_required: 'The Cloud gateway ended this sign-in. Sign in again.',
  gateway_access_denied: "The Cloud gateway refused this account's managed settings. Contact your admin.",
  proxy_invalid: 'A proxy setting is not a complete URL. Fix the proxy configuration.',
  temp_dir_unusable: 'The temp directory is unsafe or could not be created. Check its permissions on the machine.',
  cwd_unavailable: "The project's working directory was deleted, moved, or cannot be read. Restore it and try again.",
  shell_tool_missing: 'No shell tool is available on this machine.',
  session_held_by_background:
    'This conversation is running as a background session. Wait for it to finish or stop it first.',
  worktree_resume_refused: "Resume was refused: the session's worktree failed its safety checks.",
  worktree_unverified: "The session's worktree could not be verified right now. Try again.",
  cli_version_too_old: 'This Claude Code version is below the required minimum. Update Claude Code on the machine.',
  bypass_root: 'Bypass-permissions mode cannot run as root. Pick another approval mode.',
  org_config_required_unavailable:
    "Your organization's required policy settings could not be loaded. Try again shortly.",
  org_config_refused:
    "Your organization's settings were refused for this sign-in. Sign in again, or ask an admin to allow Claude Code for this account.",
  sandbox_required_unavailable:
    'A sandbox is required but cannot run on the machine. Install bubblewrap, or ask an admin to change the requirement.',
  initialize_not_first:
    'Claude Code hit an internal launch error. Restart the session; if it keeps happening, tell an admin.',
  config_file_invalid:
    'A Claude Code configuration file on the machine is not valid JSON. Fix or remove the file named below, then start the session again.',
  managed_settings_not_delivered:
    'Claude Code could not read the managed settings sent at launch. Restart the session; if it keeps happening, tell an admin.',
  initialize_fields_not_delivered:
    'Claude Code could not read the session settings sent at launch. Restart the session; if it keeps happening, tell an admin.',
  sideload_flags_disabled: 'Claude Code refused a launch flag. Restart the session.',
  resume_target_not_found: 'The conversation to resume could not be found. Start a new session instead.',
  consumer_terms_review_in_terminal:
    'The updated Consumer Terms need your answer before Claude Code can start. Run `claude` in a terminal on the machine and accept them, then start the session again.',
  consumer_terms_accept_on_web:
    'The updated Consumer Terms need your answer before Claude Code can start. Accept them at claude.ai, then start the session again.',
};

// A CLI newer than this mapping can name a reason it does not know, so any reason yields some text.
export function startupFailureText(reason: string | undefined): string | null {
  if (!reason) return null;
  return Object.hasOwn(MESSAGES, reason)
    ? MESSAGES[reason as StartupFailureReason]
    : `Claude Code failed to start (${reason}).`;
}
