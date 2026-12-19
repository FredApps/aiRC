// Keep real mail credentials and backup configuration out of disposable servers.
export function fixtureEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|temp|tmp|tmpdir|home|userprofile|pathext|comspec)$/i.test(key)));
}
