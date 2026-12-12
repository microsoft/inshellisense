let __is_escape_value = {|x| $x | str replace --all "\\" "\\\\" | str replace --all ";" "\\x3b" | str replace --all "\n" '\x0a' | str replace --all "\e" "\\x1b" | str replace --all "\a" "\\x07" }
let __is_original_PROMPT_COMMAND = if 'PROMPT_COMMAND' in $env { $env.PROMPT_COMMAND } else { "" }
let __is_native_prompt = {||
    ($env.config.shell_integration?.osc133? | default false) or (
        $env.TERM_PROGRAM? == 'vscode' and ($env.config.shell_integration?.osc633? | default false)
    )
}
# Before 0.111, Nu emitted B after the left prompt but before the prompt indicator.
let __is_version = (version)
let __is_native_indicator = (($__is_version.major? | default 0) > 0 or ($__is_version.minor? | default 0) >= 111)

let __is_update_cwd = { 
    let pwd = do $__is_escape_value $env.PWD
    $"\e]6973;CWD;($pwd)\a" 
}
let __is_custom_PROMPT_COMMAND = {
    let promptCommandType = $__is_original_PROMPT_COMMAND | describe
    mut cmd = if $promptCommandType == "closure" { do $__is_original_PROMPT_COMMAND } else { $__is_original_PROMPT_COMMAND }
    let pwd = do $__is_update_cwd
    if 'ISTERM_TESTING' in $env {
        $cmd = ""
    }
    let start = if (do $__is_native_prompt) { "" } else { "\e]133;A\a" }
    $"($start)($cmd)($pwd)"
}
$env.PROMPT_COMMAND = $__is_custom_PROMPT_COMMAND

let __is_original_PROMPT_INDICATOR = if 'PROMPT_INDICATOR' in $env { $env.PROMPT_INDICATOR } else { "" }
let __is_custom_PROMPT_INDICATOR = {
    let indicatorCommandType = $__is_original_PROMPT_INDICATOR | describe
    mut ind = if $indicatorCommandType == "closure" { do $__is_original_PROMPT_INDICATOR } else { $__is_original_PROMPT_INDICATOR }
    if 'ISTERM_TESTING' in $env {
        $ind = "> "
    }
    let end = if $__is_native_indicator and (do $__is_native_prompt) { "" } else { "\e]133;B\a" }
    $"($ind)($end)"
}
$env.PROMPT_INDICATOR = $__is_custom_PROMPT_INDICATOR