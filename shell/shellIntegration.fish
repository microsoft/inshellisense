function __is_copy_function; functions $argv[1] | sed "s/^function $argv[1]/function $argv[2]/" | source; end
set -l __is_prompt_start \e']133;A'\a
set -l __is_prompt_end \e']133;B'\a
set -l fish_version (string split . $version)
# fish 4.0 always emits A; subsequent releases gate marking on the mark-prompt feature.
if test "$fish_version[1].$fish_version[2]" = 4.0; or status test-feature mark-prompt 2>/dev/null
    set __is_prompt_start ''
    # fish started emitting B in 4.3.
    if test "$fish_version[1]" -gt 4; or test "$fish_version[2]" -ge 3
        set __is_prompt_end ''
    end
end

__is_copy_function fish_prompt is_user_prompt

function __is_escape_value
	echo $argv \
	| string replace -a '\\' '\\\\' \
	| string replace -a ';' '\\x3b' \
	| string replace -a \e '\\x1b' \
	| string replace -a \a '\\x07' \
	| string split \n | string join '\x0a' \
	;
end
function __is_update_cwd --on-event fish_prompt; set __is_cwd (__is_escape_value "$PWD"); printf "\e]6973;CWD;%s\a" $__is_cwd; end

if [ "$ISTERM_TESTING" = "1" ]
	function is_user_prompt; printf '> '; end
	set -Ua fish_features no-query-term
end

function fish_prompt --inherit-variable __is_prompt_start --inherit-variable __is_prompt_end
    set --local __user_prompt_lines (is_user_prompt)
    set --local __user_prompt (string join '\n' $__user_prompt_lines)
	set --local __prompt (string join '' $__is_prompt_start $__user_prompt $__is_prompt_end)
    # Pass the prompt as data so a literal % is not a printf conversion.
    printf '%s' $__prompt
end