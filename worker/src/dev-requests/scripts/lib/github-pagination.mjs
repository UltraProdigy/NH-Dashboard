const pageSize = 100;

export async function paginate(request, apiPath, { itemsKey = null } = {}) {
  const separator = apiPath.includes("?") ? "&" : "?";
  const items = [];

  for (let page = 1; ; page += 1) {
    const response = await request("GET", `${apiPath}${separator}per_page=${pageSize}&page=${page}`);
    const batch = itemsKey ? response?.[itemsKey] : response;

    if (!Array.isArray(batch)) {
      throw new Error(`GET ${apiPath} did not return a list${itemsKey ? ` under "${itemsKey}"` : ""}.`);
    }

    items.push(...batch);
    if (batch.length < pageSize) {
      return items;
    }
  }
}
