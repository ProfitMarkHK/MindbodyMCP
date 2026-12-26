import { spyOn } from 'bun:test';
import axios, { type AxiosRequestConfig } from 'axios';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const TIMEOUT_SPEEDUP = 100;

export interface SilentServer {
  url: string;
  received: () => number;
  answerFromNowOn: (body: unknown) => void;
  stop: () => void;
}

export async function startSilentServer(): Promise<SilentServer> {
  let received = 0;
  let answer: string | undefined;
  const server = http.createServer((req, res) => {
    received += 1;
    req.resume();
    if (answer === undefined) return;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(answer);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received: () => received,
    answerFromNowOn: (body) => {
      answer = JSON.stringify(body);
    },
    stop: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

function spedUp(config: AxiosRequestConfig | undefined): AxiosRequestConfig | undefined {
  return config?.timeout ? { ...config, timeout: config.timeout / TIMEOUT_SPEEDUP } : config;
}

export function speedUpAxiosTimeouts(): () => void {
  const realPost = axios.post.bind(axios);
  const realGet = axios.get.bind(axios);
  const post = spyOn(axios, 'post').mockImplementation(((url: string, body: unknown, config?: AxiosRequestConfig) =>
    realPost(url, body, spedUp(config))) as typeof axios.post);
  const get = spyOn(axios, 'get').mockImplementation(((url: string, config?: AxiosRequestConfig) =>
    realGet(url, spedUp(config))) as typeof axios.get);
  return () => {
    post.mockRestore();
    get.mockRestore();
  };
}
