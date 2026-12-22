// 仅允许精确域名映射。禁止协议、端口、通配符、路径和凭据。
function parseBackupHosts(text) {
  const hosts = new Map();
  const valid = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const pair = line.toLowerCase().split('=').map(part => part.trim());
    const [source, backup] = pair;
    if (pair.length !== 2 || !valid.test(source) || !valid.test(backup) ||
        source === backup || hosts.has(source)) return null;
    hosts.set(source, backup);
  }
  return hosts;
}

function backupAddress(address, hosts) {
  const url = new URL(address);
  const host = hosts.get(url.hostname);
  if (!host || url.port || url.username || url.password || url.search || url.hash) return null;
  url.hostname = host;
  return url.href;
}
