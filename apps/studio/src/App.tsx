import { useEffect } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { useChatStore } from '@/stores/chat';
import { useStudio } from '@/stores/studio';
import { ThemeProvider } from '@/components/theme-provider';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AppShell } from '@/components/shell/AppShell';
import { NewChatPage } from '@/pages/NewChatPage';
import { SessionPage } from '@/pages/SessionPage';
import { ScheduledTaskPage } from '@/pages/ScheduledTaskPage';
import { ArtifactCenterPage } from '@/pages/ArtifactCenterPage';
import { DocsPocPage } from '@/pages/DocsPocPage';
import { SkillCenterPage } from '@/pages/SkillCenterPage';
import { PersonalAgentPage } from '@/pages/PersonalAgentPage';

export default function App() {
  const init = useChatStore((s) => s.init);

  useEffect(() => {
    void init();
    // 探测后端；不可用时显示连接错误
    void useStudio.getState().probe();
  }, [init]);

  return (
    <ThemeProvider attribute="class" defaultTheme="light" enableSystem disableTransitionOnChange>
      <TooltipProvider delayDuration={200}>
        <Routes>
          <Route element={<AppShell />}>
            <Route path="/" element={<NewChatPage />} />
            <Route path="/session/:id" element={<SessionPage />} />
            <Route path="/scheduled" element={<ScheduledTaskPage />} />
            <Route path="/docs-poc/:requestId/:artifactId" element={<DocsPocPage />} />
            <Route path="/artifacts" element={<ArtifactCenterPage />} />
            <Route path="/skills" element={<SkillCenterPage />} />
            <Route path="/personal-agent" element={<PersonalAgentPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
        <Toaster position="top-center" />
      </TooltipProvider>
    </ThemeProvider>
  );
}
