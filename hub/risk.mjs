// Decides which commands need a person in "auto" mode. This catches ordinary
// mistakes and obvious abuse. It is not a sandbox and can be worked around.
const RULES = [
  [/(?:^|[\s;|&({'"])(?:remove-item|rm|ri|del|erase|rd|rmdir|clear-content|clc)(?:\.exe)?(?=$|[\s;|&)'"])/i, '删除文件（工具自带的删除可以撤销，命令删除不行）'],
  [/::delete\(|\.delete\(\s*(?:\$true)?\s*\)|\b(?:rmtree|os\.remove|os\.unlink|unlinkSync|rmSync|rmdirSync)\b|\bfind\b.*\s-delete\b/i, '在脚本里删除文件'],
  [/\b(?:format-volume|clear-disk|initialize-disk|remove-partition|diskpart|bcdedit|vssadmin|wbadmin|cipher\s+\/w|mkfs|fsutil)\b|(?:^|[\s;|&])format(?:\.com)?\s+[a-z]:/i, '磁盘或启动设置'],
  [/\breg(?:\.exe)?\s+(?:add|delete|import|copy|restore)\b|\bregedit\b|\b(?:hklm|hkcu|hkcr):|registry::/i, '修改或访问注册表'],
  [/\b(?:new|set|remove|stop|start|restart)-service\b|\bsc(?:\.exe)?\s+(?:create|config|delete|stop|start)\b|\bschtasks\b|\b(?:register|new|set|unregister)-scheduledtask\b|\\startup\\/i, '系统服务或开机启动项'],
  [/\b(?:shutdown|restart-computer|stop-computer|logoff)\b/i, '关机、重启或注销'],
  [/\b(?:stop-process|taskkill|kill|spps)\b/i, '结束其他程序'],
  [/\b(?:iex|invoke-expression)\b|downloadstring|\bfrombase64string\b|\s-e(?:nc|ncodedcommand|c)?\s+[a-z0-9+/=]{16,}|\|\s*(?:ba|z)?sh\b|\bmshta\b|\bregsvr32\b|\brundll32\b|\bcertutil\b|\bbitsadmin\b/i, '执行下载的或经过编码的代码'],
  [/-verb\s+['"]?runas|\bsudo\b|\brunas\b|set-executionpolicy|\bicacls\b|\btakeown\b|\bset-acl\b|\bnet1?\s+(?:user|localgroup|share)\b|\bnetsh\b|new-netfirewallrule|(?:add|set)-mppreference/i, '提升权限或修改安全设置'],
  [/\bgit\b[^;|&\n]*\s(?:push|clean|filter-branch|filter-repo)\b|\bgit\b[^;|&\n]*\sreset\b[^;|&\n]*--hard|\bgit\b[^;|&\n]*\s(?:checkout|restore)\s+(?:--\s|\.)|\bgit\b[^;|&\n]*\sbranch\s+-D\b|\bgit\b[^;|&\n]*\sstash\s+(?:drop|clear)\b/, '推送代码或丢弃 Git 改动'],
  [/\b(?:npm|pnpm|yarn)\s+publish\b|\btwine\s+upload\b|\bgh\s+(?:repo\s+delete|release|pr\s+(?:create|merge))\b/i, '对外发布'],
  [/\b(?:curl|wget)(?:\.exe)?\b[^\n]*(?:\s-X\s*['"]?(?:POST|PUT|PATCH|DELETE)|\s(?:-d|-F|-T|--data\S*|--form\S*|--upload-file|--post-\S+)(?=[\s=@'"]))/, '把数据发到网上'],
  [/\b(?:iwr|irm|curl|wget|invoke-webrequest|invoke-restmethod)\b[^\n]*\s-(?:method\s+['"]?(?:post|put|patch|delete)|body|infile|form)\b|\b(?:scp|sftp|rsync|ftp|send-mailmessage)\b/i, '把数据发到网上'],
  [/\.(?:ssh|aws|gnupg|kube|azure)(?:[\\/'"\s]|$)|\bid_(?:rsa|ed25519|ecdsa)\b|login data|\\user data\\|\bcmdkey\b|\bvaultcmd\b|get-storedcredential|\.git-credentials|\.credentials\.json|(?:^|[\s\\/'"=])\.env(?:\.(?!example|sample|template)\w+)?(?=$|[\s'";|&)])/i, '读取密钥或登录凭据'],
  [/toolone|\b2881[01]\b|data[\\/]hub[\\/](?:auth|config)\.json/i, '涉及 ToolOne 自身'],
  [/\b(?:launchctl|diskutil|osascript|chmod|chown|sudo|security\s+find-\w+-password)\b|\/(?:bin|usr\/bin)\/rm\b/i, '修改系统、权限或执行敏感操作'],
  [/\b(?:tailscale|cloudflared|ngrok)\b/i, '更改公网连接']
];
export function risks(command) {
  // Undo simple escapes such as r`m or r^m before matching.
  const plain = command.replace(/[`^](?=\w)/g, '');
  return [...new Set(RULES.filter(([re]) => re.test(command) || re.test(plain)).map(([, why]) => why))];
}
