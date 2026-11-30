import { addAccount } from './accounts';

void addAccount(process.argv[2] ?? '').then((password) => {
  process.stdout.write(`账号初始密码（仅显示一次）：${password}\n`);
}).catch((error: NodeJS.ErrnoException) => {
  process.stderr.write(`${error.code === 'EEXIST' ? '账号已存在' : error.message}\n`);
  process.exitCode = 1;
});
