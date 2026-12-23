// An error nothing catches: what is told, and the exit status.
process.on('exit', (code) => console.log('exit', code));
process.on('unhandledRejection', (e) => { console.log('rejected', e.message); setTimeout(() => { throw new TypeError('last'); }); });
Promise.reject(new Error('first'));
process.on('uncaughtExceptionMonitor', (e, origin) => console.log(e.message, origin));
