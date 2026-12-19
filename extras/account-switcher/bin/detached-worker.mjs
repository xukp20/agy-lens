#!/usr/bin/env node
import { coldSwitch } from '../lib/cold_switch.mjs';
import { check, errorCode, SwitchError } from '../lib/fs_safe.mjs';
import { paths } from '../lib/paths.mjs';

const [txId, slotId, scope] = process.argv.slice(2);
try {
  check(process.send && ['desktop', 'cli+hub'].includes(scope), 'INVALID_WORKER');
  const result = await coldSwitch(paths(), { txId, slotId, scope }, {
    ready: () => new Promise((resolve, reject) => {
      const onDisconnect = () => reject(new SwitchError('WORKER_CANCELLED'));
      process.once('disconnect', onDisconnect);
      process.once('message', msg => {
        process.off('disconnect', onDisconnect);
        if (msg === 'start') resolve();
        else reject(new SwitchError('WORKER_CANCELLED'));
      });
      process.send({ ready: true });
    }),
  });
  if (process.connected) process.send({ errorCode: result.errorCode });
} catch (e) {
  if (process.connected) process.send({ errorCode: errorCode(e) });
} finally {
  if (process.connected) process.disconnect();
}
