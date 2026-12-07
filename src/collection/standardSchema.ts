/**
 * The Standard Schema interface (https://standardschema.dev), as far as it is needed here.
 * Implemented by zod, valibot, arktype and others - so any of them can be used to describe items.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}

export type StandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly StandardSchemaIssue[] };

export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined;
}

/** Describes issues in one line, with the paths they concern: `title: Required, owner.name: Expected string` */
export function formatIssues(issues: readonly StandardSchemaIssue[]): string {
  return issues
    .map((issue) => {
      const path = issue.path
        ?.map((segment) => String(typeof segment === 'object' ? segment.key : segment))
        .join('.');
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join(', ');
}

type SchemaOutput<S> = S extends StandardSchemaV1<any, infer O> ? O : never;
type SchemaInput<S> = S extends StandardSchemaV1<infer I, any> ? I : never;
/** Without index signatures, as loose object schemas have them: interfaces don't */
type KnownKeys<O> = {
  [
    K in keyof O as string extends K
      ? never
      : number extends K
        ? never
        : symbol extends K
          ? never
          : K
  ]: O[K];
};

/**
 * Types items whose full shape is defined elsewhere, e.g. responses of an external API, without a cast:
 * the schema checks what the collection relies on (at least the id) and lets the rest pass, the items are typed as `T`.
 * `T` must fit the schema's output, so the schema can't check something that `T` contradicts.
 *
 * @example
 * const repos = createCollection({
 *   domain: 'repos',
 *   schema: typedSchema<GitRepository>()(z.looseObject({ id: z.string() })),
 *   id: 'id',
 * });
 */
export function typedSchema<T>() {
  return <S extends StandardSchemaV1<any, any>>(
    schema: S &
      ([T] extends [KnownKeys<SchemaOutput<S>>]
        ? unknown
        : { '~typedSchema': 'T does not fit the schema output' }),
  ): StandardSchemaV1<SchemaInput<S>, T> =>
    schema as unknown as StandardSchemaV1<SchemaInput<S>, T>;
}
