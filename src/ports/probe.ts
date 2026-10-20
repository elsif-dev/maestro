import { createServer } from "node:net";

export type PortProbe = { isFree(port: number): Promise<boolean> };

export const netProbe: PortProbe = {
  isFree(port) {
    return new Promise<boolean>((resolve, reject) => {
      const server = createServer();
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
        else reject(error);
      });
      server.listen(port, "127.0.0.1", () => server.close((error) => error ? reject(error) : resolve(true)));
    });
  },
};
