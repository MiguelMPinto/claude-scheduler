// Stand-in for the GitHub CLI: records its calls and answers from FAKE_GH, a JSON file.
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('gh version 2.0.0'); process.exit(0); }
const file = process.env.FAKE_GH;
const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
const input = args.includes('--body-file') ? fs.readFileSync(0, 'utf8') : '';
const command = args.slice(0, 2).join(' ');
const option = name => {
  const at = args.indexOf(name);
  return at === -1 ? args.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1) : args[at + 1];
};
fs.appendFileSync(cfg.calls, `${JSON.stringify({ args, input })}\n`);
const failure = cfg.fail?.[command];
if (failure) {
  console.error(failure);
  process.exit(1);
}
if (command === 'repo view') console.log(JSON.stringify(cfg.repo));
if (command === 'pr list') console.log(JSON.stringify(cfg.prs.filter(pr => (!option('--head') || pr.head === option('--head')) && pr.state === 'OPEN').map(({ number, url, head, fork = false }) => ({ number, url, headRefName: head, isCrossRepository: fork }))));
if (command === 'pr create') {
  const number = cfg.prs.length + 12;
  const url = `https://github.com/${option('-R')}/pull/${number}`;
  cfg.prs.push({ number, url, head: option('--head'), base: option('--base'), title: option('--title'), state: 'OPEN' });
  fs.writeFileSync(file, JSON.stringify(cfg));
  console.log(url);
}
if (command === 'pr view') console.log(JSON.stringify(cfg.view));
