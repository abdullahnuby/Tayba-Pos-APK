'use client'
import { Component, type ReactNode } from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'

export class SectionErrorBoundary extends Component<{children: ReactNode; sectionLabel?: string}, {failed: boolean}> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(error: unknown) { console.error('Section render failed', error) }
  render() {
    if (!this.state.failed) return this.props.children
    return <Card className="mx-auto max-w-xl border-[#ffd9a0] bg-[#fffaf0]"><CardContent className="space-y-3 p-5 text-center">
      <AlertTriangle className="mx-auto size-8 text-[#d97706]" />
      <h2 className="text-lg font-black">الصفحة دي واجهت مشكلة في عرض البيانات</h2>
      <p className="text-sm leading-6 text-muted-foreground">بياناتك سليمة، ومفيش حاجة اتحذفت. جرّب إعادة تحميل الصفحة، ولو المشكلة فضلت موجودة ابعتلنا اسم الصفحة{this.props.sectionLabel ? ` (${this.props.sectionLabel})` : ''}.</p>
      <Button className="h-10 px-5 font-black" onClick={() => this.setState({failed:false})}><RefreshCw className="me-2 size-4" />حاول تاني</Button>
    </CardContent></Card>
  }
}
