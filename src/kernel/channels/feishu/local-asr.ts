// 本地语音识别：把 16k 单声道 16 位 PCM 交给一条命令（标准输入），命令把识别出的文字打到标准输出。
// 例如 hub.channels.feishu.asrCommand = ["~/.pi/always-on/asr/venv/bin/python", "<包>/scripts/asr-whisper.py"]。
// 飞书语音识别限流（99991400）或不可用时用它兜底，或 asr = "local" 时只用它。
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';

/** 命令：字符串数组，第一项是程序；开头的 ~ 展开成家目录。 */
export function localAsrFromCommand(command: readonly string[], timeoutMs = 120_000): (pcm: Buffer) => Promise<string> {
  const argv = command.map((x) => (x === '~' || x.startsWith('~/') ? homedir() + x.slice(1) : x));
  return (pcm) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(argv[0]!, argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const out: Buffer[] = [];
      let err = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`asr command timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => {
        err = (err + d.toString('utf8')).slice(-2_000);
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(out).toString('utf8').trim());
        else reject(new Error(`asr command exited ${code}: ${err.trim().split('\n').slice(-3).join(' ').slice(0, 300)}`));
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(pcm);
    });
}
