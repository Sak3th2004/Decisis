import Resolver from '@forge/resolver';

// Resolver functions are registered here by the UI features.
const resolver = new Resolver();

export const uiResolver = resolver.getDefinitions();
