'use strict';

const fs = require('node:fs');
const path = require('node:path');

// A server without this number would ignore `project` and analyze the open project, so the CLI
// starts no run on one.
const SERVER_API = 2;

const serverFile = (claudeDir) => path.join(claudeDir, '.memory', 'server.json');

function readServerFile(claudeDir) {
  try {
    return JSON.parse(fs.readFileSync(serverFile(claudeDir), 'utf8'));
  } catch {
    return null;
  }
}

module.exports = { SERVER_API, readServerFile, serverFile };
