// Stand-in for an AI CLI: records what it received and behaves as FAKE_* asks.
const fs = require('fs');
if (process.argv[2] === '--version') { console.log('fake 1.2.3'); process.exit(0); }
// The final answer, in the format that the arguments ask for.
const ANSWER = process.argv[2] === 'exec' ? '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'
  : process.argv.includes('--output-format') ? '{"type":"result","subtype":"success","is_error":false,"result":"ok"}' : 'ok';
const chunks = [];
process.stdin.on('data', d => chunks.push(d));
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8');
  const cfg = JSON.parse(fs.readFileSync(process.env.FAKE_CONFIG || __dirname + '/none.json', 'utf8'));
  fs.appendFileSync(cfg.calls, JSON.stringify({ prompt, args: process.argv.slice(2), cwd: process.cwd(), pid: process.pid, at: Date.now() }) + '\n');
  if (cfg.write) fs.writeFileSync(cfg.write, 'made by agent\n');
  if (cfg.junction) fs.symlinkSync(cfg.junction, 'node_modules', 'junction');
  if (cfg.script) require('child_process').execSync(cfg.script, { stdio: 'ignore' });
  if (cfg.tolerant) { try { require('child_process').execSync(cfg.tolerant, { stdio: 'ignore' }); } catch { /* allowed to fail */ } }
  if (cfg.orphanMs) {
    // A dev server left behind: it keeps this process's stdout open.
    const orphan = require('child_process').spawn(process.execPath, ['-e', `setTimeout(()=>{},${cfg.orphanMs})`], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, cwd: cfg.orphanHere ? process.cwd() : require('os').tmpdir(), windowsHide: true });
    orphan.unref();
    if (cfg.orphanFile) fs.writeFileSync(cfg.orphanFile, String(orphan.pid));
  }
  if (cfg.output) console.log(cfg.output);
  if (cfg.stderr) console.error(cfg.stderr);
  if (!cfg.silent && !/"type":"result"/.test(cfg.output)) console.log(ANSWER);
  if (cfg.removeCwd) {
    const cwd = process.cwd();
    process.chdir(require('os').tmpdir());
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
  setTimeout(() => {
    fs.appendFileSync(cfg.calls, JSON.stringify({ end: true, at: Date.now() }) + '\n');
    process.exit(cfg.code || 0);
  }, cfg.sleep || 0);
});
