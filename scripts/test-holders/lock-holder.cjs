// test helper: acquire the shared single-instance lock and stay alive
// (the suite SIGKILLs it via spawnSync timeout)
const path = require('path')
const { acquireSingleInstanceLock } = require(path.join(__dirname, '..', 'service', 'single-instance.cjs'))
const lock = acquireSingleInstanceLock()
if (!lock.acquired) { console.log('HOLDER_REFUSED'); process.exit(3) }
console.log('HOLDER_STARTED')
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
setInterval(() => {}, 60000)
