# Source this from ~/.bashrc or ~/.zshrc (PimOS does it for its terminals): `. pimos-shell-hook.sh`.
#
# After each command that ran PIM_HOOK_MIN_SEC seconds (10 unless set) or longer, or that failed, it tells the PimOS hook daemon ($PIM_OS_SOCK) with a
# `pimos.cmd.done` event: the command, its exit status, how long it took, where it ran and which tmux pane. The event is sent from a background
# process, so a prompt never waits for it, and nothing is printed if the daemon is not there. It also keeps PIM_LAST_EXIT, the status of the last
# command, in the environment, which is how `pim ask` knows what just failed.
#
# Bash and zsh only: bash runs `__pimos_preexec` from a DEBUG trap and `__pimos_precmd` from PROMPT_COMMAND; zsh runs them as preexec and precmd hooks.
# The command shown is the one bash or zsh was running when the command started: for a pipeline in bash, its first command.

# Only an interactive shell has prompts to hook, and a shell that sources this twice is hooked once.
case "$-" in *i*) ;; *) return 0 ;; esac
[ -n "${__PIMOS_HOOK_LOADED:-}" ] && return 0
__PIMOS_HOOK_LOADED=1

__pimos_cmd=""
__pimos_started=""
# bash only: set once the prompt is shown, so that only the first command a person runs after it, and not what PROMPT_COMMAND itself runs, starts the clock.
__pimos_armed=""

# The text of a JSON string from $1: quotes, backslashes and control characters escaped, and cut to 300 characters.
__pimos_json_string() {
	local s="${1:0:300}"
	s="${s//\\/\\\\}"
	s="${s//\"/\\\"}"
	s="${s//$'\n'/\\n}"
	s="${s//$'\r'/\\r}"
	s="${s//$'\t'/\\t}"
	# What is left of the control characters is dropped: JSON cannot hold them.
	s="$(printf '%s' "$s" | LC_ALL=C tr -d '\000-\037')"
	printf '%s' "$s"
}

# Writes the event $1, whose payload is $2, to the socket and closes; the daemon's answer is not wanted.
__pimos_send() {
	local sock="${PIM_OS_SOCK:-/tmp/pimos-hooks.sock}"
	[ -S "$sock" ] || return 0
	if command -v socat >/dev/null 2>&1; then
		printf '%s\n' "$1" | socat -T2 - "UNIX-CONNECT:$sock" >/dev/null 2>&1
	elif command -v nc >/dev/null 2>&1; then
		printf '%s\n' "$1" | nc -U -w 2 "$sock" >/dev/null 2>&1
	elif command -v pim >/dev/null 2>&1; then
		pim event pimos.cmd.done "$2" >/dev/null 2>&1
	fi
}

__pimos_preexec() {
	# bash runs its DEBUG trap before every simple command, so only the first one after a prompt starts the clock.
	if [ -n "${BASH_VERSION:-}" ]; then
		[ -n "${COMP_LINE:-}" ] && return 0
		[ -n "$__pimos_armed" ] || return 0
		__pimos_armed=""
		__pimos_cmd="$BASH_COMMAND"
	else
		__pimos_cmd="$1"
	fi
	__pimos_started="$SECONDS"
}

__pimos_arm() {
	__pimos_armed=1
}

__pimos_precmd() {
	local rc=$?
	# The status of the last command, for `pim ask`.
	export PIM_LAST_EXIT="$rc"
	[ -n "$__pimos_started" ] || return "$rc"
	local took=$((SECONDS - __pimos_started))
	local cmd="$__pimos_cmd"
	__pimos_started=""
	__pimos_cmd=""
	local min="${PIM_HOOK_MIN_SEC:-10}"
	case "$min" in '' | *[!0-9]*) min=10 ;; esac
	if [ "$took" -ge "$min" ] || [ "$rc" -ne 0 ]; then
		local payload
		payload="{\"command\":\"$(__pimos_json_string "$cmd")\",\"exitCode\":$rc,\"durationSec\":$took,\"cwd\":\"$(__pimos_json_string "$PWD")\",\"pane\":\"$(__pimos_json_string "${TMUX_PANE:-}")\"${PIM_CHAT_ID:+,\"chatId\":\"$(__pimos_json_string "$PIM_CHAT_ID")\"}}"
		# In a subshell that is itself in the background, so the shell prints no job number and never waits.
		( __pimos_send "{\"action\":\"event\",\"kind\":\"pimos.cmd.done\",\"payload\":$payload}" "$payload" & ) >/dev/null 2>&1
	fi
	return "$rc"
}

if [ -n "${ZSH_VERSION:-}" ]; then
	autoload -Uz add-zsh-hook
	add-zsh-hook preexec __pimos_preexec
	add-zsh-hook precmd __pimos_precmd
elif [ -n "${BASH_VERSION:-}" ]; then
	trap '__pimos_preexec' DEBUG
	case ";${PROMPT_COMMAND:-};" in
		*";__pimos_precmd;"*) ;;
		*) PROMPT_COMMAND="__pimos_precmd;${PROMPT_COMMAND:+${PROMPT_COMMAND%;};}__pimos_arm" ;;
	esac
fi
