const TOP_COMMANDS = [
  "auth",
  "send",
  "emails",
  "contacts",
  "templates",
  "domains",
  "inbox",
  "webhooks",
  "suppressions",
  "dns",
  "usage",
  "status",
  "whoami",
  "completion",
];

const SUBCOMMANDS = {
  auth: ["login", "status", "list", "switch", "logout"],
  emails: ["send", "send-batch", "list", "get", "events"],
  contacts: ["import"],
  templates: ["list", "get", "create", "update", "delete"],
  domains: ["list", "get", "add", "verify", "delete", "receiving", "setup"],
  inbox: ["list", "get"],
  webhooks: ["list", "create", "update", "confirm", "delete", "deliveries", "replay", "verify", "listen"],
  suppressions: ["list", "add", "remove"],
  dns: ["check"],
  completion: ["bash", "zsh", "fish"],
};

export function renderCompletion(shell) {
  if (shell === "bash") {
    return `# fairmailer bash completion
_fairmailer_completions() {
  local cur prev cmd
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  cmd="\${COMP_WORDS[1]}"
  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${TOP_COMMANDS.join(" ")}" -- "\${cur}") )
    return 0
  fi
  case "\${cmd}" in
${Object.entries(SUBCOMMANDS)
  .map(
    ([k, subs]) =>
      `    ${k}) COMPREPLY=( $(compgen -W "${subs.join(" ")}" -- "\${cur}") ) ;;`,
  )
  .join("\n")}
  esac
}
complete -F _fairmailer_completions fairmailer
`;
  }
  if (shell === "zsh") {
    return `#compdef fairmailer
_fairmailer() {
  local -a top
  top=(
${TOP_COMMANDS.map((c) => `    '${c}'`).join("\n")}
  )
  if (( CURRENT == 2 )); then
    _describe 'command' top
    return
  fi
  case "\$words[2]" in
${Object.entries(SUBCOMMANDS)
  .map(([k, subs]) => `    ${k}) compadd ${subs.join(" ")} ;;`)
  .join("\n")}
  esac
}
_fairmailer "$@"
`;
  }
  if (shell === "fish") {
    const lines = ["# fairmailer fish completion"];
    for (const cmd of TOP_COMMANDS) {
      lines.push(`complete -c fairmailer -f -n "__fish_use_subcommand" -a "${cmd}"`);
    }
    for (const [cmd, subs] of Object.entries(SUBCOMMANDS)) {
      for (const sub of subs) {
        lines.push(`complete -c fairmailer -f -n "__fish_seen_subcommand_from ${cmd}" -a "${sub}"`);
      }
    }
    return lines.join("\n") + "\n";
  }
  throw new Error(`Unsupported shell "${shell}". Choose bash, zsh, or fish.`);
}
