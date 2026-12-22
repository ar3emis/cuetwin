/** One shared limit for filmstrips and scrub windows from every editor window. */
function createThumbnailQueue(limit = 2) {
  const urgent = [];
  const background = [];
  let running = 0;
  const pump = () => {
    while (running < limit && (urgent.length || background.length)) {
      const job = urgent.shift() || background.shift();
      running++;
      Promise.resolve().then(job.work).then(job.resolve, job.reject).finally(() => {
        running--;
        pump();
      });
    }
  };
  return (work, foreground = false) => new Promise((resolve, reject) => {
    (foreground ? urgent : background).push({ work, resolve, reject });
    pump();
  });
}

module.exports = { createThumbnailQueue };
