import Resolver from '@forge/resolver';

// Resolver functions are added by the UI stories (PREC-25, PREC-26, PREC-34, PREC-66).
const resolver = new Resolver();

export const uiResolver = resolver.getDefinitions();
