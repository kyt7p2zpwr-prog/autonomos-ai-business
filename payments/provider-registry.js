const providerIdPattern = /^[a-z][a-z0-9_-]{1,31}$/;

export function createPaymentProviderRegistry(initialProviders = []) {
  const providers = new Map();
  const registry = {
    register(provider) {
      if (!provider || typeof provider.id !== "string" || !providerIdPattern.test(provider.id)) throw new TypeError("Payment provider must have a valid id.");
      if (typeof provider.handle !== "function") throw new TypeError("Payment provider must implement handle(context).");
      if (providers.has(provider.id)) throw new Error("Payment provider already registered: " + provider.id);
      providers.set(provider.id, Object.freeze({ id: provider.id, handle: provider.handle }));
      return registry;
    },
    has(id) { return providers.has(id); },
    get(id) { return providers.get(id) || null; },
    list() { return [...providers.keys()]; },
    async dispatch(context) {
      const match = context.url.pathname.match(/^\/api\/(?:real\/)?payments\/([a-z][a-z0-9_-]{1,31})\/(checkout|callback|confirm)$/);
      if (!match) return false;
      const provider = providers.get(match[1]);
      if (!provider) return context.send(context.res, 501, { error: "Bu ödeme sağlayıcısı henüz etkin değil.", provider: match[1], availableProviders: [...providers.keys()] });
      return provider.handle(context);
    },
  };
  for (const provider of initialProviders) registry.register(provider);
  return registry;
}
