/**
 * Android: read the app's OWN log lines from the device during a test.
 *
 * The app (MRH-StoreFront-App src/utils/logger.ts) prints every log entry at
 * or above its LOG_LEVEL (release builds: warn) with console.log, which React
 * Native writes to logcat under the tag ReactNativeJS, formatted as
 *   [WARN] [useContent] home content shell rejected — … {"reason":"…"}
 * Reading them in the test lets a failure name the app-side cause directly,
 * instead of someone digging it out of the pipeline's logcat.txt later.
 *
 * Uses Appium's `mobile: shell`, which the local Appium server allows
 * (config/appium.ts: allowInsecure uiautomator2:adb_shell). Never throws:
 * returns [] when the log cannot be read.
 */
import { driver } from '@wdio/globals';
import { App } from './app';
import { createLogger } from './logger';
import { isAndroid } from './platform';

const log = createLogger('device-log');

const shell = async (command: string, args: string[]): Promise<string> =>
  String(await driver.execute('mobile: shell', { command, args, timeout: 20_000 }));

/**
 * The current app process's log lines (tag ReactNativeJS) that match `filter`,
 * oldest first, at most `max` (the latest ones).
 */
export async function appLogLines(filter: RegExp, max = 20): Promise<string[]> {
  if (!isAndroid()) return [];
  try {
    const pid = (await shell('pidof', [App.appId()])).trim().split(/\s+/)[0];
    if (!/^\d+$/.test(pid ?? '')) return [];
    const output = await shell('logcat', ['-d', '-v', 'time', `--pid=${pid}`, 'ReactNativeJS:V', '*:S']);
    return output
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => filter.test(line))
      .slice(-max);
  } catch (error) {
    log.warn(`Could not read the app's device log (${(error as Error).message})`);
    return [];
  }
}
