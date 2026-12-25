import plugin from 'tailwindcss/plugin';

function scaled(value: string, properties: string[]): Record<string, string> {
  const px = /^(\d*\.?\d+)px$/.exec(value)?.[1];
  if (px === undefined) return {};
  return Object.fromEntries(properties.map((property) => [property, `calc(${px} * var(--ui-px))`]));
}

/**
 * 让 `text-[13px]`、`leading-[18px]` 跟随「界面字号」：px 数按默认 14px 界面字号来写，
 * 乘上 --ui-px 缩放，默认设置下与写死 px 完全相同。装着文字的固定尺寸容器用
 * `h-[calc(18*var(--ui-px))]`。确实不该缩放的字见 src/tooling/uiFontScale.test.ts。
 */
export default plugin(({ matchUtilities }) => {
  matchUtilities(
    {
      text: (value) => scaled(value, ['font-size']),
      leading: (value) => scaled(value, ['--tw-leading', 'line-height']),
    },
    { type: 'length', modifiers: 'any' }
  );
});
