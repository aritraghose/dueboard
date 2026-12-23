import { DemoControls, DemoFrame, useDemo } from "@/components/landing/demo-player";

export function HeroDemo() {
  const demo = useDemo("day", (controller) => controller.reset());
  return (
    <div className="flex flex-col gap-4">
      <DemoFrame
        demo={demo}
        scene="day"
        title="Dueboard, with a sample day"
        minWidth={1120}
        menu
        className="h-[42rem] md:h-[clamp(34rem,82svh,50rem)]"
      />
      <DemoControls demo={demo} />
    </div>
  );
}
