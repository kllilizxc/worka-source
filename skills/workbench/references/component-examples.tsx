// Compilable examples for the shared component catalogue. Regions are extracted by build-component-catalogue.ts.
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Slider } from "@/components/ui/slider";
import { Toggle } from "@/components/ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Progress } from "@/components/ui/progress";
import { TooltipProvider, Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Dialog, DialogTrigger, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Sheet, SheetTrigger, SheetContent, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { Drawer, DrawerTrigger, DrawerContent, DrawerTitle, DrawerDescription } from "@/components/ui/drawer";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { AlertDialog, AlertDialogTrigger, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogCancel, AlertDialogAction } from "@/components/ui/alert-dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Table, TableHeader, TableHead, TableBody, TableRow, TableCell } from "@/components/ui/table";
import { Calendar } from "@/components/ui/calendar";
import { Command, CommandInput, CommandList, CommandEmpty, CommandGroup, CommandItem } from "@/components/ui/command";
import { Accordion, AccordionItem, AccordionTrigger, AccordionContent } from "@/components/ui/accordion";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@/components/ui/collapsible";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";
import { Bar, BarChart, XAxis } from "@/components/charts";
import { NoteSurface, NoteHeader, Section, List, ListRow, EmptyState, StatusBadge, SyncStatusBadge, HeroStat, Ring, Sparkline, BarMini, DayGrid } from "@realiz3r/worka-react";

export function ButtonExample() {
  // #region Button
  return <Button onClick={() => console.log("add")}>Add item</Button>;
  // #endregion
}

export function InputExample() {
  // #region Input
  return <Input aria-label="Title" placeholder="Item title" />;
  // #endregion
}

export function TextareaExample() {
  // #region Textarea
  return <Textarea aria-label="Notes" placeholder="Notes" />;
  // #endregion
}

export function LabelExample() {
  // #region Label
  return <div><Label htmlFor="example-name">Name</Label><Input id="example-name" /></div>;
  // #endregion
}

export function SelectExample() {
  // #region Select
  return <Select defaultValue="week"><SelectTrigger aria-label="Period"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="week">This week</SelectItem><SelectItem value="month">This month</SelectItem></SelectContent></Select>;
  // #endregion
}

export function CheckboxExample() {
  // #region Checkbox
  return <label className="flex items-center gap-2"><Checkbox defaultChecked />Complete</label>;
  // #endregion
}

export function SwitchExample() {
  // #region Switch
  return <label className="flex items-center gap-2"><Switch />Reminders</label>;
  // #endregion
}

export function RadioGroupExample() {
  // #region RadioGroup
  return <RadioGroup defaultValue="today" aria-label="Due date"><label><RadioGroupItem value="today" />Today</label><label><RadioGroupItem value="later" />Later</label></RadioGroup>;
  // #endregion
}

export function SliderExample() {
  // #region Slider
  return <Slider aria-label="Progress" defaultValue={[40]} max={100} />;
  // #endregion
}

export function ToggleExample() {
  // #region Toggle
  return <Toggle aria-label="Pin item">Pin</Toggle>;
  // #endregion
}

export function ToggleGroupExample() {
  // #region ToggleGroup
  return <ToggleGroup type="single" defaultValue="week" aria-label="Period"><ToggleGroupItem value="week">Week</ToggleGroupItem><ToggleGroupItem value="month">Month</ToggleGroupItem></ToggleGroup>;
  // #endregion
}

export function TabsExample() {
  // #region Tabs
  return <Tabs defaultValue="active"><TabsList><TabsTrigger value="active">Active</TabsTrigger><TabsTrigger value="done">Done</TabsTrigger></TabsList><TabsContent value="active">Three open tasks</TabsContent><TabsContent value="done">Two completed tasks</TabsContent></Tabs>;
  // #endregion
}

export function CardExample() {
  // #region Card
  return <Card><CardHeader><CardTitle>This week</CardTitle><CardDescription>Recorded activity</CardDescription></CardHeader><CardContent>18 completed</CardContent></Card>;
  // #endregion
}

export function BadgeExample() {
  // #region Badge
  return <Badge variant="secondary">In progress</Badge>;
  // #endregion
}

export function AvatarExample() {
  // #region Avatar
  return <Avatar><AvatarFallback>WA</AvatarFallback></Avatar>;
  // #endregion
}

export function SeparatorExample() {
  // #region Separator
  return <Separator />;
  // #endregion
}

export function SkeletonExample() {
  // #region Skeleton
  return <Skeleton className="h-8 w-full" aria-label="Loading" />;
  // #endregion
}

export function ProgressExample() {
  // #region Progress
  return <Progress aria-label="Completed" value={65} />;
  // #endregion
}

export function TooltipExample() {
  // #region Tooltip
  return <TooltipProvider><Tooltip><TooltipTrigger asChild><Button variant="outline">Details</Button></TooltipTrigger><TooltipContent>Read the full record</TooltipContent></Tooltip></TooltipProvider>;
  // #endregion
}

export function PopoverExample() {
  // #region Popover
  return <Popover><PopoverTrigger asChild><Button>Summary</Button></PopoverTrigger><PopoverContent>Three items remain.</PopoverContent></Popover>;
  // #endregion
}

export function DropdownMenuExample() {
  // #region DropdownMenu
  return <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost">Actions</Button></DropdownMenuTrigger><DropdownMenuContent><DropdownMenuItem onSelect={() => console.log("archive")}>Archive</DropdownMenuItem></DropdownMenuContent></DropdownMenu>;
  // #endregion
}

export function DialogExample() {
  // #region Dialog
  return <Dialog><DialogTrigger asChild><Button>Edit</Button></DialogTrigger><DialogContent><DialogTitle>Edit item</DialogTitle><DialogDescription>Change the title.</DialogDescription><Input aria-label="Title" /></DialogContent></Dialog>;
  // #endregion
}

export function SheetExample() {
  // #region Sheet
  return <Sheet><SheetTrigger asChild><Button>Details</Button></SheetTrigger><SheetContent><SheetTitle>Item details</SheetTitle><SheetDescription>Read the complete record.</SheetDescription></SheetContent></Sheet>;
  // #endregion
}

export function DrawerExample() {
  // #region Drawer
  return <Drawer><DrawerTrigger asChild><Button>Details</Button></DrawerTrigger><DrawerContent><DrawerTitle>Item details</DrawerTitle><DrawerDescription>Read the complete record.</DrawerDescription></DrawerContent></Drawer>;
  // #endregion
}

export function AlertExample() {
  // #region Alert
  return <Alert><AlertTitle>Unable to refresh</AlertTitle><AlertDescription>Your previous data is still available.</AlertDescription></Alert>;
  // #endregion
}

export function AlertDialogExample() {
  // #region AlertDialog
  return <AlertDialog><AlertDialogTrigger asChild><Button variant="destructive">Delete</Button></AlertDialogTrigger><AlertDialogContent><AlertDialogTitle>Delete item?</AlertDialogTitle><AlertDialogDescription>This removes the selected item.</AlertDialogDescription><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction onClick={() => console.log("delete")}>Delete</AlertDialogAction></AlertDialogContent></AlertDialog>;
  // #endregion
}

export function ScrollAreaExample() {
  // #region ScrollArea
  return <ScrollArea className="h-40"><p>Scrollable content with a visible scrollbar.</p></ScrollArea>;
  // #endregion
}

export function TableExample() {
  // #region Table
  return <Table><TableHeader><TableRow><TableHead>Category</TableHead><TableHead>Amount</TableHead></TableRow></TableHeader><TableBody><TableRow><TableCell>Food</TableCell><TableCell>350</TableCell></TableRow></TableBody></Table>;
  // #endregion
}

export function CalendarExample() {
  // #region Calendar
  return <Calendar mode="single" aria-label="Choose a date" />;
  // #endregion
}

export function CommandExample() {
  // #region Command
  return <Command><CommandInput placeholder="Search items" /><CommandList><CommandEmpty>No results.</CommandEmpty><CommandGroup heading="Tasks"><CommandItem>Prepare review</CommandItem></CommandGroup></CommandList></Command>;
  // #endregion
}

export function AccordionExample() {
  // #region Accordion
  return <Accordion type="single" collapsible><AccordionItem value="details"><AccordionTrigger>Details</AccordionTrigger><AccordionContent>Evidence and notes.</AccordionContent></AccordionItem></Accordion>;
  // #endregion
}

export function CollapsibleExample() {
  // #region Collapsible
  return <Collapsible><CollapsibleTrigger asChild><Button variant="ghost">More</Button></CollapsibleTrigger><CollapsibleContent>Additional details.</CollapsibleContent></Collapsible>;
  // #endregion
}

export function ChartExample() {
  // #region Chart
  return <ChartContainer config={{count:{label:"Completed",color:"var(--chart-1)"}}} className="h-40 w-full"><BarChart data={[{day:"Mon",count:3},{day:"Tue",count:5}]}><XAxis dataKey="day" /><ChartTooltip content={<ChartTooltipContent />} /><Bar dataKey="count" fill="var(--chart-1)" isAnimationActive={false} /></BarChart></ChartContainer>;
  // #endregion
}

export function NoteSurfaceExample() {
  // #region NoteSurface
  return <NoteSurface header={<NoteHeader name="Daily habits" />}><Ring label="Today" value={3} max={4} /></NoteSurface>;
  // #endregion
}

export function NoteHeaderExample() {
  // #region NoteHeader
  return <NoteHeader name="Daily habits" />;
  // #endregion
}

export function SectionExample() {
  // #region Section
  return <Section title="This week" action={<Button variant="ghost">View all</Button>}><HeroStat label="Completed" value={18} /></Section>;
  // #endregion
}

export function ListExample() {
  // #region List
  return <List><ListRow title="Read for 20 minutes" description="Today" trailing={<StatusBadge>Done</StatusBadge>} /></List>;
  // #endregion
}

export function ListRowExample() {
  // #region ListRow
  return <List><ListRow title="Prepare review" description="Due tomorrow" onPress={() => console.log("open")} /></List>;
  // #endregion
}

export function EmptyStateExample() {
  // #region EmptyState
  return <EmptyState title="No items yet" description="Add your first item to start." action={{label:"Add",onPress:()=>console.log("add")}} />;
  // #endregion
}

export function StatusBadgeExample() {
  // #region StatusBadge
  return <StatusBadge tone="success" dot>Completed</StatusBadge>;
  // #endregion
}

export function SyncStatusBadgeExample() {
  // #region SyncStatusBadge
  return <SyncStatusBadge lastSyncedAt="2026-11-21T09:30:00Z" onRefresh={() => console.log("refresh")} />;
  // #endregion
}

export function HeroStatExample() {
  // #region HeroStat
  return <HeroStat label="Completed this week" value={18} unit="items" delta="3 more than last week" />;
  // #endregion
}

export function RingExample() {
  // #region Ring
  // label names the figure for assistive technology; center is the visible value.
  return <Ring label="Today" value={3} max={4} center="3 / 4" />;
  // #endregion
}

export function SparklineExample() {
  // #region Sparkline
  return <Sparkline label="Last seven days" values={[1,3,2,4,6,5,8]} />;
  // #endregion
}

export function BarMiniExample() {
  // #region BarMini
  return <BarMini label="Spending" items={[{label:"Food",value:350},{label:"Travel",value:120}]} />;
  // #endregion
}

export function DayGridExample() {
  // #region DayGrid
  return <DayGrid label="Recent days" days={[{date:"2026-11-01",value:1},{date:"2026-11-02",value:0}]} />;
  // #endregion
}
