#!/usr/bin/env node
'use strict';
// Private CLI bridge. JSON goes in/out through pipes; never log document contents.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
require('../judge.js');
const engine = require('../engine.js');
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  raw += chunk;
  if (Buffer.byteLength(raw, 'utf8') > 8 * 1024 * 1024) {
    process.stderr.write('输入记录过大。\n'); process.exit(1);
  }
});
process.stdin.on('end', () => {
  try {
    const input = JSON.parse(raw);
    if (input.action === 'config') {
      const context = {};
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'cloud-config.js'), 'utf8'), context, {timeout:1000});
      const config = context.ToyCloudConfig;
      if (!config || typeof config !== 'object') throw new Error('缺少云连接配置。');
      const result = {};
      for (const k of ['apiKey', 'projectId', 'collection', 'namespace']) result[k] = config[k];
      process.stdout.write(JSON.stringify({result}));
      return;
    }
    if (input.action === 'school-year') {
      process.stdout.write(JSON.stringify({result:{school_year:engine.schoolYear(input.now, input.time_zone)}}));
      return;
    }
    let doc = input.doc;
    let result;
    if (input.action === 'create') {
      doc = engine.createYearDoc(input.year, {now:input.now, timeZone:input.time_zone});
      result = {ok:true};
    } else {
      engine.validateYearDoc(doc, input.year);
      switch (input.action) {
        case 'validate': result = {ok:true}; break;
        case 'refresh': result = {changed:engine.refresh(doc, input.now)}; break;
        case 'parent-ready': result = engine.parentReady(doc, input.id, input.now); break;
        case 'review': result = engine.startReview(doc, input.now); break;
        default: throw new Error('不支持这个云端操作。');
      }
    }
    process.stdout.write(JSON.stringify({doc,result}));
  } catch (_) {
    // Engine error text can mention imported values. Keep the outer CLI error safe.
    process.stderr.write('玩具店记录或操作未通过检查。\n'); process.exitCode = 1;
  }
});
