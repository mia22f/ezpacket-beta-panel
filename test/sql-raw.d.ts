declare module "*.sql?raw" {
  const sql: string;
  export default sql;
}
declare module "*.js?raw" {
  const source: string;
  export default source;
}
