import type { Tag } from "@dueboard/api/rpc";
import { createFileRoute } from "@tanstack/react-router";
import { PencilIcon } from "lucide-react";
import { useState } from "react";
import { LoadingRows } from "@/components/loading-rows";
import { CreateButton, Page, PageHeader } from "@/components/page";
import { TagChip } from "@/components/tag-chip";
import { TagDialog, type TagDialogTarget } from "@/components/tag-dialog";
import { Button } from "@/components/ui/button";
import { useKeyShortcut } from "@/hooks/use-key-shortcut";
import { useTags } from "@/hooks/use-tasks";

export const Route = createFileRoute("/_app/tags")({
  head: () => ({ meta: [{ title: "Tags · Dueboard" }] }),
  component: Tags,
});

function Tags() {
  const tags = useTags();
  const [target, setTarget] = useState<TagDialogTarget | null>(null);
  const [open, setOpen] = useState(false);
  const edit = (tag: Tag | null) => {
    setTarget({ tag });
    setOpen(true);
  };
  useKeyShortcut("n", () => edit(null));
  const system = tags?.filter((tag) => tag.systemKind) ?? [];
  const own = tags?.filter((tag) => !tag.systemKind) ?? [];

  return (
    <Page>
      <PageHeader title="Tags">
        <CreateButton label="New tag" onClick={() => edit(null)} />
      </PageHeader>
      <div className="flex w-full flex-col gap-6 pb-8">
        <TagSection title="Your tags" description="Deleting one moves its tasks to default.">
          {!tags ? (
            <LoadingRows rows={2} meta={false} end="h-5 w-16" className="divide-y" rowClassName="py-4" />
          ) : own.length > 0 ? (
            <TagList tags={own} onEdit={edit} />
          ) : (
            <p className="py-3 text-sm text-muted-foreground">No tags of your own yet.</p>
          )}
        </TagSection>
        <TagSection title="Built-in tags" description="You can recolor these, not rename them.">
          {tags ? (
            <TagList tags={system} onEdit={edit} />
          ) : (
            <LoadingRows rows={3} meta={false} end="h-5 w-16" className="divide-y" rowClassName="py-4" />
          )}
        </TagSection>
      </div>
      <TagDialog target={target} open={open} onOpenChange={setOpen} />
    </Page>
  );
}

function TagSection({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5 px-1">
        <h2 className="font-medium">{title}</h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      <div className="rounded-xl border bg-card px-4 py-1 shadow-(--card-shadow)">{children}</div>
    </section>
  );
}

function TagList({ tags, onEdit }: { tags: readonly Tag[]; onEdit: (tag: Tag) => void }) {
  return (
    <ul className="divide-y">
      {tags.map((tag) => (
        <li key={tag.id} className="flex items-center justify-between gap-3 py-2.5">
          <TagChip name={tag.name} color={tag.color} className="max-w-60" />
          <Button size="sm" variant="ghost" onClick={() => onEdit(tag)} aria-label={`Edit ${tag.name}`}>
            <PencilIcon />
            {tag.systemKind ? "Recolor" : "Edit"}
          </Button>
        </li>
      ))}
    </ul>
  );
}
