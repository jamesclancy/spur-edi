/** Fetches and fails on a non-2xx status, naming the status and a short body excerpt. */
export async function fetchOk(url: string | URL, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(url, init);
  if (!response.ok) {
    const body = (await response.text()).slice(0, 200);
    throw new Error(`HTTP ${response.status} from ${new URL(url).pathname}: ${body}`);
  }
  return response;
}

export async function fetchJson(url: string | URL, init: RequestInit = {}): Promise<unknown> {
  const response = await fetchOk(url, init);
  return response.json();
}
