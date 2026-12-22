// Stand-in for an AI CLI: records what it received and behaves as FAKE_* asks.
const fs = require('fs');
const chunks = [];
process.stdin.on('data', d => chunks.push(d));
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8');
  const cfg = JSON.parse(fs.readFileSync(process.env.FAKE_CONFIG || __dirname + '/none.json', 'utf8'));
  fs.appendFileSync(cfg.calls, JSON.stringify({ prompt, args: process.argv.slice(2), cwd: process.cwd(), at: Date.now() }) + '\n');
  if (cfg.write) fs.writeFileSync(cfg.write, 'made by agent\n');
  if (cfg.junction) fs.symlinkSync(cfg.junction, 'node_modules', 'junction');
  if (cfg.script) require('child_process').execSync(cfg.script, { stdio: 'ignore' });
  if (cfg.orphanMs) {
    // A dev server left behind: it keeps this process's stdout open.
    require('child_process').spawn(process.execPath, ['-e', `setTimeout(()=>{},${cfg.orphanMs})`], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, cwd: require('os').tmpdir(), windowsHide: true }).unref();
  }
  if (cfg.output) console.log(cfg.output);
  setTimeout(() => {
    fs.appendFileSync(cfg.calls, JSON.stringify({ end: true, at: Date.now() }) + '\n');
    process.exit(cfg.code || 0);
  }, cfg.sleep || 0);
});
