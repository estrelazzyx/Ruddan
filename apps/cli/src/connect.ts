/**
 * 命令行用到的 @marina/connect。
 *
 * 现在走相对路径：@marina/connect 是新包，内核统一 npm install 之前还没有链接进 node_modules。
 * 链接之后把下面这一行换成 `export * from '@marina/connect';` 即可，别处不用动。
 */
export * from '../../../packages/connect/src/index.ts';
