// Keep SDK access injectable so shell/session isolation can be tested offline.
export function createSandboxTerminalAccess({ getSandbox }) {
  return {
    async open(record, onData) {
      const sandbox = await getSandbox(record.sandboxId);
      const id = `terminal-${record._id}`;
      let exists = true;
      try { await sandbox.process.getPtySessionInfo(id); }
      catch (error) {
        if (error.statusCode !== 404 && error.status !== 404 && error.response?.status !== 404) throw error;
        exists = false;
      }
      const handle = exists
        ? await sandbox.process.connectPty(id, { onData })
        : await sandbox.process.createPty({ id, cwd: record.workspaceDirectory, cols: 100, rows: 20, envs: { TERM: "xterm-256color" }, onData });
      try { await handle.waitForConnection(); return handle; }
      catch (error) { await handle.disconnect().catch(() => {}); throw error; }
    },
    async readFiles(record, challenge) {
      const sandbox = await getSandbox(record.sandboxId);
      const files = {};
      let total = 0;
      for (const file of challenge.files.filter((item) => challenge.editablePaths.includes(item.path))) {
        const remotePath = `${record.workspaceDirectory}/${file.path}`;
        const info = await sandbox.fs.getFileDetails(remotePath);
        if (info.size > 100000 || info.isDir) throw new Error("Unsupported workspace file");
        const data = await sandbox.fs.downloadFile(remotePath);
        total += data.length;
        if (data.length > 100000 || total > 1000000 || data.includes(0)) throw new Error("Unsupported workspace file");
        files[file.path] = data.toString("utf8");
      }
      return files;
    },
  };
}
