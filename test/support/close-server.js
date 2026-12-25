'use strict';

// Runs in a child process: prints how long the process stays alive after server.close().
process.env.WHISPER_NODE_LOG_LEVEL = 'ERROR';
const path = require('node:path');
const { createWhisperServer } = require('../../dist/index');

(async () => {
  const server = await createWhisperServer({
    modelPath: process.argv[2],
    launcher: { file: process.execPath, args: [path.join(__dirname, 'fake-whisper-server.js')] },
  });
  await server.transcribePCM(Buffer.alloc(32000, 7));
  await server.close();
  const closed = Date.now();
  process.on('exit', () => console.log(Date.now() - closed));
})();
