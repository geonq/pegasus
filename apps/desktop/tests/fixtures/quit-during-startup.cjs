const { app, protocol } = require("electron");

const handle = protocol.handle.bind(protocol);
protocol.handle = (scheme, handler) => {
  app.quit();
  return handle(scheme, handler);
};
