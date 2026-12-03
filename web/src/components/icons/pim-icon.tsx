import { forwardRef, type SVGProps } from "react";
import { cn } from "~/lib/utils";

export type PimIconProps = SVGProps<SVGSVGElement> & {
  size?: number | string;
  /** Omit to follow the enclosing button. False explicitly keeps the icon at rest. */
  pressed?: boolean;
};

export type PimIcon = ReturnType<typeof createIcon>;

/** The two silhouettes are baked at build time; open drawings need only one layer. */
export function createIcon(
  name: string,
  drawing: { frame: string; pressed: string; strokes: string },
) {
  const Icon = forwardRef<SVGSVGElement, PimIconProps>(function Icon(
    { size = 24, pressed, className, children, ...props },
    ref,
  ) {
    const details = drawing.strokes ? (
      <path d={drawing.strokes} fill="none" stroke="currentColor" />
    ) : null;
    return (
      // biome-ignore lint/a11y/noSvgWithoutTitle: Decorative by default; labels and child titles are supplied through SVG props.
      <svg
        aria-hidden={
          !props["aria-label"] && !props["aria-labelledby"] && !children
            ? true
            : undefined
        }
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        strokeWidth={1.85}
        strokeLinecap="round"
        strokeLinejoin="round"
        {...props}
        ref={ref}
        data-pressed={pressed}
        className={cn("pim-icon", className)}
      >
        {drawing.frame ? (
          <>
            <g className="pim-icon-rest">
              <path
                d={drawing.frame}
                fill="currentColor"
                fillRule="evenodd"
                stroke="none"
              />
              {details}
            </g>
            <g
              className="pim-icon-press"
              transform="translate(0 1.55)"
              style={{ display: "var(--pim-icon-press, none)" }}
            >
              <path
                d={drawing.pressed}
                fill="currentColor"
                fillRule="evenodd"
                stroke="none"
              />
              {details}
            </g>
          </>
        ) : (
          <g className="pim-icon-line">{details}</g>
        )}
        {children}
      </svg>
    );
  });
  Icon.displayName = `${name}Icon`;
  return Icon;
}
