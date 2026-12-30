/**
 * FR-TRM-07。detached 只分离进程组。systemd 停服时仍会清理整个服务控制组，
 * 因此只在用户服务模式下请同一用户管理器单独跟踪宿主及其终端。
 * --scope 沿用调用方的参数、日志描述符和筛选过的环境。宿主结束后自动回收。
 */
export function hostLaunch(
  file: string,
  args: string[],
  env: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
  server: NodeJS.ProcessEnv = process.env,
) {
  if (platform !== 'linux' || server.MARINA_SYSTEMD_USER !== '1') return { file, args, env };
  const runtime = server.XDG_RUNTIME_DIR || '/run/user/' + process.getuid?.();
  return {
    file: '/usr/bin/systemd-run',
    args: ['--user', '--scope', '--quiet', '--collect', '--description=Ruddan terminal host', '--', file, ...args],
    env: { ...env, XDG_RUNTIME_DIR: runtime },
  };
}
