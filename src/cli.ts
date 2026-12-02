import { statSync, readFileSync } from 'node:fs';
import { InputError, parseJson } from './contract.js';
import { InspectionStore, Conflict, Missing } from './store.js';

function read(path: string) {
  const entry = statSync(path);
  if (!entry.isFile() || entry.size > 12 * 1024 * 1024) {
    throw new InputError('path', '请输入不超过 12 MiB 的普通文件');
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  return parseJson(text);
}

interface Command {
  arguments: string[];
  description: string;
  run: (store: InspectionStore, args: string[]) => unknown;
}

const commands: Record<string, Command> = {
  inspect: {
    arguments: ['setup.json', 'strip.json'],
    description: '载入标定和线扫，保存检测报告',
    run: (store, [setup, strip]) => {
      const input = read(strip);
      store.register(read(setup));
      return store.insert(input);
    },
  },
  setup: {
    arguments: ['setup.json'],
    description: '登记不可变标定',
    run: (store, [file]) => store.register(read(file)),
  },
  scan: {
    arguments: ['strip.json'],
    description: '使用已登记的标定检测',
    run: (store, [file]) => store.insert(read(file)),
  },
  report: {
    arguments: ['strip-id'],
    description: '读取报告及材料指纹',
    run: (store, [id]) => store.report(id),
  },
  replay: {
    arguments: ['strip-id'],
    description: '重放并复核报告指纹',
    run: (store, [id]) => store.replay(id),
  },
  tile: {
    arguments: ['strip-id', 'stage', 'window.json'],
    description: '查看一个阶段的有界网格窗口',
    run: (store, [id, stage, file]) => store.window(id, stage, read(file)),
  },
  evidence: {
    arguments: ['strip-id', 'filter', 'region'],
    description: '查阅区域内各相机的直接测量及参与情况',
    run: (store, [id, filter, region]) => store.evidence(id, filter, region),
  },
  shared: {
    arguments: ['strip-id', 'filter'],
    description: '共源方差可选模式：长条带逐格核算同源读数的抵消与放大',
    run: (store, [id, filter]) => store.sharedStrip(id, filter),
  },
  'shared-cell': {
    arguments: ['strip-id', 'filter', 'window.json'],
    description: '重放窗口内各格的共享原始来源、系数路径与方差分解',
    run: (store, [id, filter, file]) => store.sharedWindow(id, filter, read(file)),
  },
  diagnostics: {
    arguments: ['strip-id', 'diagnostics.json'],
    description: '定位直射与斜射出现偏差的行列和区间',
    run: (store, [id, file]) => store.diagnostics(id, read(file)),
  },
  compare: {
    arguments: ['strip-id', 'candidate-id', 'limits.json'],
    description: '在同一原始片段上对比两份标定',
    run: (store, [id, candidate, file]) => store.review(id, candidate, read(file)),
  },
  list: {
    arguments: ['setup-id'],
    description: '浏览指定标定的报告目录第一页',
    run: (store, [id]) => store.list(id, undefined, 20),
  },
};

function help() {
  return Object.entries(commands).map(([name, command]) =>
    '  ' + [name, ...command.arguments].join(' ') + '\n    ' + command.description,
  ).join('\n');
}

function run(args: string[]) {
  const [first, ...tail] = args;
  if (first === undefined || first === '--help') {
    console.log('用法 npm run inspect -- [--db path] 命令及参数\n' + help());
    return;
  }
  const path = first === '--db' ? tail.shift() : process.env.FILM_DB;
  const name = first === '--db' ? tail.shift() : first;
  const command = name && Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!command || tail.length !== command.arguments.length || (first === '--db' && !path)) {
    throw new InputError('command', '用法错误，运行 npm run inspect -- --help 查看支持的命令');
  }
  const store = new InspectionStore(path ?? ':memory:');
  try {
    console.log(JSON.stringify(command.run(store, tail), null, 2));
  } finally {
    store.close();
  }
}

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof InputError || error instanceof Missing || error instanceof Conflict ? 2 : 1;
}
