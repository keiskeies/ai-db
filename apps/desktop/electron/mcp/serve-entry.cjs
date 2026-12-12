// 纯 Node 进程入口（gateway 集成测试与手工调试用）：node serve-entry.cjs
require('./server.cjs').run({ allowWrite: process.argv.includes('--allow-write') });
